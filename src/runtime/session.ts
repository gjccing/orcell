import type { Step } from "../core/types.js";
import { loggedScope } from "../events/identity.js";
import type { EventListener } from "../events/types.js";
import type { EventPublisher } from "../events/publisher.js";
import type { RunStateProjector, RunSnapshot } from "../events/projector.js";
import type { WorkflowContext } from "./context.js";
import { asError, isCancelled, throwIfAborted } from "./errors.js";
import type { ExpressionEvaluator } from "./executor.js";
import { invokeStep } from "./invoke.js";
import { runNode, type ActiveVisit, type NodeCall } from "./lifecycle.js";
import type { ExecutorRegistry } from "./registry.js";
import {
  ContainerLifecycle,
  outcomeFromError,
  type ContainerExecution,
  type ContainerInstance,
  type ExecutionOutcome,
} from "./container-execution.js";
import { cleanupMessage, type CleanupResult } from "./resources.js";
import { activateTrigger, releaseTrigger, type TriggerActivation } from "../triggers/activation.js";
import { createDefaultTriggerRegistry } from "../triggers/defaults.js";
import type { TriggerDeclaration } from "../triggers/types.js";
import type { TriggerRegistry } from "../triggers/registry.js";

interface PendingOutput {
  path: string;
  value: unknown;
  execution: ContainerExecution;
  instance: ContainerInstance;
}

interface OutputCall {
  expression: string;
  scopes: readonly string[];
}

/** Runtime session for one run. It executes steps and expressions; it does not walk a workflow tree. */
export class Runtime {
  current: ActiveVisit | undefined;
  readonly lifecycle: ContainerLifecycle;
  private readonly evaluatedOutputs = new Set<string>();
  private readonly pendingOutputs = new Map<string, PendingOutput>();
  private readonly isolatedOpen: string[] = [];
  private readonly triggers: TriggerRegistry;
  private readonly activations = new Map<string, TriggerActivation>();

  constructor(
    readonly wf: WorkflowContext,
    readonly events: EventPublisher,
    readonly registry: ExecutorRegistry,
    readonly expressions: ExpressionEvaluator,
    readonly runSignal?: AbortSignal,
    private readonly projector?: RunStateProjector,
    lifecycle?: ContainerLifecycle,
    triggers?: TriggerRegistry,
  ) {
    this.lifecycle = lifecycle ?? new ContainerLifecycle(events, runSignal);
    this.triggers = triggers ?? createDefaultTriggerRegistry();
  }

  get signal(): AbortSignal | undefined {
    return this.lifecycle.currentSignal() ?? this.runSignal;
  }

  subscribe(listener: EventListener): () => void {
    return this.events.subscribe(listener);
  }

  getRunSnapshot(): RunSnapshot {
    return this.projector?.snapshot() ?? { status: "unknown", observed: true, nodes: [], containers: [] };
  }

  async openRoot(): Promise<void> {
    await this.lifecycle.openRoot();
  }

  async enterContainer(path: string, isolated = false): Promise<void> {
    await this.lifecycle.sync(path === "/" ? [] : path.slice(1).split("/"));
    if (isolated) {
      this.wf.enterIsolation(path === "/" ? [] : path.slice(1).split("/"));
      this.isolatedOpen.push(path);
    }
  }

  sealIsolation(path: string): void {
    if (this.isolatedOpen.at(-1) !== path) {
      throw new Error(`Cannot seal isolation for '${path}'`);
    }
    this.wf.sealIsolation();
  }

  /**
   * Open the container trigger and bind the first event to this instance.
   * Build never calls this method.
   */
  async startContainerTrigger(path: string, declaration: TriggerDeclaration): Promise<void> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot start trigger for '${path}' because the current container is '${execution?.definitionPath ?? "none"}'`);
    }
    if (this.activations.has(path)) throw new Error(`Trigger for '${path}' is already active`);
    const signal = execution.currentInstance?.signal ?? execution.signal;
    const activation = await activateTrigger({
      registry: this.triggers,
      declaration,
      path,
      args: this.wf.args(),
      signal,
      events: this.events,
    });
    this.activations.set(path, activation);
    this.wf.bindTrigger(activation.event);
    execution.own({
      name: `trigger:${path}`,
      close: async () => {
        await this.releaseContainerTrigger(path);
      },
    });
  }

  private async releaseContainerTrigger(path: string): Promise<void> {
    const activation = this.activations.get(path);
    if (!activation) return;
    this.activations.delete(path);
    if (this.wf.trigger()?.id === activation.event.id) this.wf.unbindTrigger();
    await this.events.publish({
      type: "trigger-end",
      payload: { definitionPath: path, trigger: activation.declaration.type },
    });
    await releaseTrigger(activation);
  }

  async leaveContainer(path: string): Promise<void> {
    const scopes = path === "/" ? [] : path.slice(1).split("/");
    const parent = scopes.slice(0, -1);
    await this.lifecycle.sync(parent);
    this.reconcileIsolation();
  }

  private reconcileIsolation(): void {
    const open = new Set(this.lifecycle.openPaths());
    while (this.isolatedOpen.length > 0) {
      const path = this.isolatedOpen.at(-1)!;
      if (open.has(path)) break;
      this.wf.leaveIsolation(path === "/" ? [] : path.slice(1).split("/"));
      this.isolatedOpen.pop();
    }
  }

  /**
   * Complete a nested container: evaluate output, hold it, close, then commit the return.
   * Goto sync uses leaveContainer and skips output.
   */
  async completeContainer(path: string, output?: OutputCall, isolated = false): Promise<void> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot complete container '${path}' because the current container is '${execution?.definitionPath ?? "none"}'`);
    }
    const instance = execution.currentInstance;
    if (!instance) throw new Error(`Container '${path}' has no running instance`);
    if (output) await this.evaluateContainerOutput(execution, instance, output);
    try {
      await this.lifecycle.leave(path);
    } catch (error) {
      this.pendingOutputs.delete(instance.instanceId);
      this.reconcileIsolation();
      throw error;
    }
    this.reconcileIsolation();
    await this.commitPendingOutput(
      instance.instanceId,
      execution.outcome === "succeeded" && instance.outcome === "succeeded",
      isolated,
    );
  }

  /** Evaluate a declared root output while the worker is still open. Commit happens after root cleanup. */
  async finishRootBody(fallback: unknown, output?: OutputCall): Promise<unknown> {
    if (!output) return fallback;
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== "/") {
      throw new Error("Root output requires the root container");
    }
    const instance = execution.currentInstance;
    if (!instance) throw new Error("Root container has no running instance");
    const value = await this.evaluateContainerOutput(execution, instance, output);
    return value;
  }

  /** Publish a successful root return after cleanup and terminal outcome commit. */
  async commitRootOutput(): Promise<void> {
    const pending = [...this.pendingOutputs.values()].find((item) => item.path === "/");
    if (!pending) return;
    const succeeded = pending.execution.outcome === "succeeded" && pending.instance.outcome === "succeeded";
    await this.commitPendingOutput(pending.instance.instanceId, succeeded);
  }

  discardPendingOutputs(): void {
    this.pendingOutputs.clear();
  }

  async syncContainers(scopes: readonly string[]): Promise<void> {
    await this.lifecycle.sync(scopes);
    this.reconcileIsolation();
  }

  /** Leave containers that are not ancestors of `scopes`. Skips their output. */
  async unwindContainers(scopes: readonly string[]): Promise<void> {
    await this.syncContainers(scopes);
  }

  async finishContainers(outcome: ExecutionOutcome = "succeeded", message?: string): Promise<CleanupResult> {
    const result = await this.lifecycle.finish(outcome, message);
    this.reconcileIsolation();
    return result;
  }

  async failContainers(error: unknown): Promise<CleanupResult> {
    const result = await this.lifecycle.finish(outcomeFromError(error, this.runSignal), error instanceof Error ? error.message : String(error));
    this.reconcileIsolation();
    return result;
  }

  cancelContainers(): void {
    this.lifecycle.cancel();
  }

  cleanupFailure(result: CleanupResult): Error | undefined {
    const message = cleanupMessage(result);
    return message ? new Error(`Container cleanup failed: ${message}`) : undefined;
  }

  runNode(call: NodeCall, body: () => Promise<void>): Promise<void> {
    return this.runNodeInContainer(call, body);
  }

  invokeStep(step: Step): Promise<unknown> {
    throwIfAborted(this.signal);
    return invokeStep(step, this);
  }

  evaluate(expression: string, scopes: readonly string[] = []): Promise<unknown> {
    throwIfAborted(this.signal);
    return this.expressions.evaluate(expression, this.wf, scopes, {
      nodeId: this.current?.nodeId,
      visitId: this.current?.visitId,
      signal: this.signal,
    });
  }

  async recordInput(name: string, value: unknown, scopes: readonly string[]): Promise<void> {
    await this.events.publish({
      type: "input",
      nodeId: this.current?.nodeId,
      visitId: this.current?.visitId,
      payload: { scope: loggedScope(scopes), name, value },
    });
  }

  async recordGoto(target: string, jump: boolean, value: unknown, scopes: readonly string[]): Promise<void> {
    await this.events.publish({
      type: "goto",
      nodeId: this.current?.nodeId,
      visitId: this.current?.visitId,
      payload: { scope: loggedScope(scopes), target, jump, value },
    });
  }

  private async evaluateContainerOutput(
    execution: ContainerExecution,
    instance: ContainerInstance,
    output: OutputCall,
  ): Promise<unknown> {
    throwIfAborted(this.signal);
    if (this.evaluatedOutputs.has(instance.instanceId)) {
      const pending = this.pendingOutputs.get(instance.instanceId);
      if (pending) return pending.value;
      throw new Error(`Container '${execution.definitionPath}' output was already evaluated`);
    }
    this.evaluatedOutputs.add(instance.instanceId);
    const started = Date.now();
    const identity = {
      definitionPath: execution.definitionPath,
      containerExecutionId: execution.executionId,
      containerInstanceId: instance.instanceId,
      ...(execution.parent ? { parentExecutionId: execution.parent.executionId } : {}),
      ...(instance.parentInstanceId ? { parentInstanceId: instance.parentInstanceId } : {}),
    };
    await this.events.publish({ type: "container-output-start", payload: identity });
    try {
      const value = await this.expressions.evaluate(output.expression, this.wf, output.scopes, {
        signal: this.signal,
      });
      throwIfAborted(this.signal);
      if (value === undefined) throw new Error(`Output returned undefined: ${output.expression}`);
      await this.events.publish({
        type: "container-output-end",
        payload: { ...identity, status: "succeeded", duration: Date.now() - started, value },
      });
      this.pendingOutputs.set(instance.instanceId, {
        path: execution.definitionPath,
        value,
        execution,
        instance,
      });
      return value;
    } catch (error) {
      const status = isCancelled(error) ? "cancelled" : "failed";
      await this.events.publish({
        type: "container-output-end",
        payload: {
          ...identity,
          status,
          duration: Date.now() - started,
          message: asError(error).message,
        },
      });
      throw error;
    }
  }

  private async commitPendingOutput(instanceId: string, succeeded: boolean, exported = false): Promise<void> {
    const pending = this.pendingOutputs.get(instanceId);
    this.pendingOutputs.delete(instanceId);
    if (!pending || !succeeded) return;
    if (pending.path !== "/") {
      if (exported) this.wf.recordExportedReturn(pending.path, pending.value);
      else this.wf.recordReturn(pending.path, pending.value);
    }
    await this.events.publish({
      type: "container-return",
      payload: {
        definitionPath: pending.execution.definitionPath,
        containerExecutionId: pending.execution.executionId,
        containerInstanceId: pending.instance.instanceId,
        ...(pending.execution.parent ? { parentExecutionId: pending.execution.parent.executionId } : {}),
        ...(pending.instance.parentInstanceId ? { parentInstanceId: pending.instance.parentInstanceId } : {}),
        value: pending.value,
      },
    });
  }

  async recordExit(stop: string, leave: boolean, value: unknown, scopes: readonly string[]): Promise<void> {
    await this.events.publish({
      type: "exit",
      nodeId: this.current?.nodeId,
      visitId: this.current?.visitId,
      payload: { scope: loggedScope(scopes), stop, leave, value },
    });
  }

  private async runNodeInContainer(call: NodeCall, body: () => Promise<void>): Promise<void> {
    if (this.lifecycle.current) await this.lifecycle.sync(call.scopes);
    return runNode(this, call, body);
  }
}
