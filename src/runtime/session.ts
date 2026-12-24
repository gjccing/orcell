import type { Step } from "../core/types.js";
import { loggedScope } from "../events/identity.js";
import type { EventListener } from "../events/types.js";
import type { EventPublisher } from "../events/publisher.js";
import { DEFAULT_LIVE_HISTORY_LIMIT, type RunStateProjector, type RunSnapshot } from "../events/projector.js";
import type { WorkflowContext } from "./context.js";
import { CancelledError, LifecycleError, asError, isCancelled, isLifecycleError, isTimeout, throwIfAborted, TimeoutError } from "./errors.js";
import { ContainerScheduler, type CompletionReason, type ContainerSchedule } from "./scheduler.js";
import type { Clock } from "./clock.js";
import { systemClock } from "./clock.js";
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
import { cleanupMessage, combineCleanup, type CleanupResult } from "./resources.js";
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

interface InstanceBinding {
  path: string;
  instanceId: string;
  token: symbol;
}

/** Runtime session for one run. It executes steps and expressions; it does not walk a workflow tree. */
export class Runtime {
  current: ActiveVisit | undefined;
  readonly lifecycle: ContainerLifecycle;
  private readonly evaluatedOutputs = new Set<string>();
  private readonly pendingOutputs = new Map<string, PendingOutput>();
  private readonly isolatedOpen: string[] = [];
  private readonly triggers: TriggerRegistry;
  private readonly bindings = new Map<string, InstanceBinding>();
  readonly scheduler: ContainerScheduler;
  private lastRootOutput: { present: boolean; value?: unknown } = { present: false };
  private schedulerCleanup: CleanupResult = { failures: [] };

  constructor(
    readonly wf: WorkflowContext,
    readonly events: EventPublisher,
    readonly registry: ExecutorRegistry,
    readonly expressions: ExpressionEvaluator,
    readonly runSignal?: AbortSignal,
    private readonly projector?: RunStateProjector,
    lifecycle?: ContainerLifecycle,
    triggers?: TriggerRegistry,
    clock: Clock = systemClock,
  ) {
    this.lifecycle = lifecycle ?? new ContainerLifecycle(events, runSignal);
    this.triggers = triggers ?? createDefaultTriggerRegistry();
    this.scheduler = new ContainerScheduler(this.triggers, events, clock);
  }

  get signal(): AbortSignal | undefined {
    const path = this.lifecycle.current?.definitionPath;
    const timeout = path ? this.scheduler.instanceSignal(path) : undefined;
    if (timeout?.aborted) return timeout;
    return this.lifecycle.currentSignal() ?? this.runSignal;
  }

  subscribe(listener: EventListener): () => void {
    return this.events.subscribe(listener);
  }

  getRunSnapshot(): RunSnapshot {
    return this.projector?.snapshot() ?? {
      status: "unknown",
      observed: true,
      nodes: [],
      containers: [],
      history: {
        mode: "bounded",
        truncated: false,
        limit: DEFAULT_LIVE_HISTORY_LIMIT,
        retained: { executions: 0, instances: 0, visits: 0, attempts: 0 },
        executions: { started: 0, succeeded: 0, failed: 0, cancelled: 0, timedOut: 0 },
        instances: { started: 0, succeeded: 0, failed: 0, cancelled: 0, timedOut: 0 },
        visits: { started: 0, succeeded: 0, failed: 0, cancelled: 0 },
      },
    };
  }

  pendingOutputCount(): number {
    return this.pendingOutputs.size;
  }

  evaluatedOutputCount(): number {
    return this.evaluatedOutputs.size;
  }

  async openRoot(): Promise<void> {
    await this.lifecycle.openRoot();
  }

  /** Explicit instance creation for non-scheduled callers. Scheduled containers admit instances through the scheduler. */
  async startInstance(): Promise<void> {
    const execution = this.lifecycle.current;
    if (!execution) throw new LifecycleError("Cannot start an instance before a container execution is open");
    if (this.scheduler.hasActiveActivation(execution.definitionPath)) {
      throw new LifecycleError(`Cannot start an instance of scheduled container '${execution.definitionPath}'`);
    }
    if (execution.currentInstance && execution.currentInstance.state !== "closed") return;
    await execution.startInstance();
  }

  async enterContainer(path: string, isolated = false): Promise<void> {
    const parent = this.lifecycle.current;
    if (path !== "/" && parent && (!parent.currentInstance || parent.currentInstance.state !== "running")) {
      throw new Error(`Cannot enter '${path}' because parent '${parent.definitionPath}' has no running instance`);
    }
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
   * Delegates to the scheduler admission path.
   */
  async startContainerTrigger(path: string, declaration: TriggerDeclaration): Promise<void> {
    await this.beginActivation(path, {
      path,
      trigger: declaration,
      runs: 1,
    });
    const admitted = await this.takeInstance(path, false);
    if (!admitted) throw new Error(`Trigger '${declaration.type}' completed without an event`);
  }

  async leaveContainer(path: string): Promise<void> {
    const scopes = path === "/" ? [] : path.slice(1).split("/");
    const parent = scopes.slice(0, -1);
    await this.closeActivation(path, { outcome: "succeeded", reason: "natural" });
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
    if (this.scheduler.get(path) && this.bindings.has(path)) {
      await this.finishInstance(path, output, isolated);
      await this.leaveContainer(path);
      return;
    }
    const instance = execution.currentInstance;
    if (!instance || instance.state === "closed") {
      throw new Error(`Container '${path}' has no running instance`);
    }
    if (output) await this.evaluateContainerOutput(execution, instance, output);
    try {
      await this.lifecycle.leave(path);
    } catch (error) {
      this.releaseInstanceState(instance.instanceId);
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
    if (this.lastRootOutput.present) return this.lastRootOutput.value;
    if (!output) return fallback;
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== "/") {
      throw new Error("Root output requires the root container");
    }
    const instance = execution.currentInstance;
    if (!instance || instance.state === "closed") return fallback;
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
    this.evaluatedOutputs.clear();
  }

  async syncContainers(scopes: readonly string[]): Promise<void> {
    await this.lifecycle.sync(scopes);
    this.reconcileIsolation();
  }

  /** Leave containers that are not ancestors of `scopes`. Skips their output. */
  async unwindContainers(scopes: readonly string[]): Promise<void> {
    const open = this.lifecycle.openPaths();
    for (const path of [...open].reverse()) {
      if (path === "/") continue;
      const keep = path === "/" || scopes.some((_, index) => `/${scopes.slice(0, index + 1).join("/")}` === path) || (scopes.length === 0 && path === "/");
      if (keep) continue;
      const stillNeeded = ancestorKept(path, scopes);
      if (!stillNeeded) {
        this.scheduler.requestStop(path, "goto");
        this.scheduler.recordOutcome(path, "succeeded", "goto");
      }
    }
    await this.syncContainers(scopes);
  }

  async beginActivation(path: string, schedule: ContainerSchedule): Promise<void> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot activate '${path}' because the current container is '${execution?.definitionPath ?? "none"}'`);
    }
    if (execution.currentInstance && execution.currentInstance.state !== "closed") {
      throw new LifecycleError(`Cannot activate scheduled container '${path}' while a manual instance is running`);
    }
    const signal = execution.signal;
    await this.scheduler.begin({ ...schedule, path, executionId: execution.executionId }, { args: this.wf.args(), signal });
    execution.own({
      name: `scheduler:${path}`,
      close: async () => {
        await this.closeActivation(path);
      },
    });
  }

  async takeInstance(path: string, isolated = false): Promise<boolean> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot take an instance of '${path}'`);
    }
    if (execution.currentInstance && execution.currentInstance.state !== "closed") {
      throw new LifecycleError(`Container '${path}' already has an active instance admission`);
    }
    const signal = execution.signal;
    let event;
    try {
      event = await this.scheduler.takeInstance(path, signal);
    } catch (error) {
      if (isLifecycleError(error)) throw error;
      const outcome = outcomeFromError(error, signal);
      this.scheduler.recordOutcome(path, outcome, isTimeout(error) ? "timeout" : outcome === "cancelled" ? "cancelled" : "provider-next");
      throw error;
    }
    if (!event) return false;
    if (!execution.currentInstance || execution.currentInstance.state === "closed") {
      await execution.startInstance();
    }
    const instance = execution.currentInstance;
    if (!instance) throw new Error(`Container '${path}' has no running instance`);
    this.scheduler.bindInstance(path, instance.instanceId);
    const token = this.wf.bindTrigger(event);
    this.bindings.set(path, { path, instanceId: instance.instanceId, token });
    if (isolated) {
      this.wf.enterIsolation(path === "/" ? [] : path.slice(1).split("/"));
      this.isolatedOpen.push(path);
    }
    this.scheduler.ownInstanceTimeout(path, instance);
    return true;
  }

  async finishInstance(path: string, output?: OutputCall, isolated = false): Promise<boolean> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot finish instance of '${path}'`);
    }
    const instance = execution.currentInstance;
    if (!instance) throw new Error(`Container '${path}' has no running instance`);
    const timeoutSignal = this.scheduler.instanceSignal(path);
    const timeoutAlready = Boolean(timeoutSignal?.aborted && isTimeout(timeoutSignal.reason));
    try {
      if (timeoutAlready) {
        throw timeoutSignal!.reason instanceof Error ? timeoutSignal!.reason : new TimeoutError();
      }
      if (output) await this.evaluateContainerOutput(execution, instance, output);
      const pending = this.pendingOutputs.get(instance.instanceId);
      await execution.completeInstance("succeeded");
      const committed = instance.outcome === "succeeded" && !instance.signal.aborted && !this.runSignal?.aborted;
      if (isolated) {
        this.wf.leaveIsolation(path === "/" ? [] : path.slice(1).split("/"));
        this.isolatedOpen.pop();
      }
      await this.commitPendingOutput(instance.instanceId, committed, isolated);
      this.releaseInstanceState(instance.instanceId);
      if (!committed) throw new CancelledError();
      if (committed && path === "/") {
        this.lastRootOutput = pending ? { present: true, value: pending.value } : this.lastRootOutput;
      } else if (committed && pending) {
        this.scheduler.recordSuccess(path, pending.value, true);
      }
      this.unbindPath(path);
      return await this.scheduler.finishInstance(path, "succeeded");
    } catch (error) {
      this.releaseInstanceState(instance.instanceId);
      const classified = classifyInstanceError(error, timeoutAlready ? timeoutSignal?.reason : undefined, instance.signal);
      await execution.completeInstance(classified.outcome, error instanceof Error ? error.message : String(error));
      if (isolated && this.isolatedOpen.at(-1) === path) {
        this.wf.leaveIsolation(path === "/" ? [] : path.slice(1).split("/"));
        this.isolatedOpen.pop();
      }
      this.unbindPath(path);
      await this.scheduler.finishInstance(path, classified.outcome, classified.reason);
      throw classified.error;
    }
  }

  requestStopInstances(path: string): void {
    this.scheduler.requestStop(path, "exit-scope");
  }

  lastOutput(path: string): unknown {
    if (path === "/") return this.lastRootOutput.present ? this.lastRootOutput.value : undefined;
    const activation = this.scheduler.get(path);
    return activation?.lastSuccessfulOutput.present ? activation.lastSuccessfulOutput.value : undefined;
  }

  async finishContainers(outcome: ExecutionOutcome = "succeeded", message?: string): Promise<CleanupResult> {
    const reason: CompletionReason = outcome === "cancelled" ? "cancelled" : outcome === "timed-out" ? "timeout" : outcome === "failed" ? "body" : "natural";
    const schedulerCleanup = await this.scheduler.closeAll({ outcome, reason });
    const combinedScheduler = combineCleanup(this.schedulerCleanup, schedulerCleanup);
    const finishOutcome = outcome === "succeeded" && combinedScheduler.failures.length > 0 ? "failed" : outcome;
    const result = await this.lifecycle.finish(finishOutcome, message);
    this.reconcileIsolation();
    this.discardPendingOutputs();
    return combineCleanup(combinedScheduler, result);
  }

  async failContainers(error: unknown): Promise<CleanupResult> {
    const outcome = outcomeFromError(error, this.runSignal);
    const reason: CompletionReason = isTimeout(error) ? "timeout" : outcome === "cancelled" ? "cancelled" : "body";
    for (const path of this.lifecycle.openPaths()) {
      this.scheduler.recordOutcome(path, outcome, reason);
    }
    const schedulerCleanup = await this.scheduler.closeAll({ outcome, reason });
    const result = await this.lifecycle.finish(outcome, error instanceof Error ? error.message : String(error));
    this.reconcileIsolation();
    this.discardPendingOutputs();
    return combineCleanup(this.schedulerCleanup, schedulerCleanup, result);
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
    this.throwIfInstanceStopped();
    return invokeStep(step, this);
  }

  evaluate(expression: string, scopes: readonly string[] = []): Promise<unknown> {
    this.throwIfInstanceStopped();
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

  private throwIfInstanceStopped(): void {
    const path = this.lifecycle.current?.definitionPath;
    const timeout = path ? this.scheduler.instanceSignal(path) : undefined;
    if (timeout?.aborted) {
      throw timeout.reason instanceof Error ? timeout.reason : new TimeoutError();
    }
    throwIfAborted(this.signal);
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
    this.evaluatedOutputs.delete(instanceId);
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

  private releaseInstanceState(instanceId: string): void {
    this.pendingOutputs.delete(instanceId);
    this.evaluatedOutputs.delete(instanceId);
  }

  private unbindPath(path: string): void {
    const binding = this.bindings.get(path);
    if (!binding) return;
    this.bindings.delete(path);
    this.wf.unbindTrigger(binding.token);
  }

  private executionFor(path: string): ContainerExecution | undefined {
    let current = this.lifecycle.current;
    while (current) {
      if (current.definitionPath === path) return current;
      current = current.parent;
    }
    return undefined;
  }

  private async closeActivation(path: string, fallback?: { outcome: ExecutionOutcome; reason: CompletionReason }): Promise<void> {
    this.unbindPath(path);
    const closed = await this.scheduler.close(path, fallback);
    if (closed?.cleanup?.failures.length) {
      this.schedulerCleanup = combineCleanup(this.schedulerCleanup, closed.cleanup);
      this.executionFor(path)?.absorbCleanup(closed.cleanup);
    }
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

function ancestorKept(path: string, scopes: readonly string[]): boolean {
  if (scopes.length === 0) return path === "/";
  for (let index = 0; index < scopes.length; index += 1) {
    if (`/${scopes.slice(0, index + 1).join("/")}` === path) return true;
  }
  return false;
}

function classifyInstanceError(
  error: unknown,
  priorTimeout: unknown,
  signal: AbortSignal,
): { outcome: ExecutionOutcome; reason: CompletionReason; error: unknown } {
  if (isTimeout(error) || isTimeout(priorTimeout)) {
    return { outcome: "timed-out", reason: "timeout", error: isTimeout(error) ? error : priorTimeout };
  }
  if (isCancelled(error)) return { outcome: "cancelled", reason: "cancelled", error };
  if (error != null) return { outcome: "failed", reason: "body", error };
  if (signal.aborted) {
    const outcome = isTimeout(signal.reason) ? "timed-out" : "cancelled";
    return { outcome, reason: outcome === "timed-out" ? "timeout" : "cancelled", error };
  }
  return { outcome: "failed", reason: "body", error };
}
