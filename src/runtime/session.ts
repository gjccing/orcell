import type { Step } from "../core/types.js";
import { loggedScope } from "../events/identity.js";
import type { EventListener } from "../events/types.js";
import type { EventPublisher } from "../events/publisher.js";
import type { RunStateProjector, RunSnapshot } from "../events/projector.js";
import type { WorkflowContext } from "./context.js";
import { throwIfAborted } from "./errors.js";
import type { ExpressionEvaluator } from "./executor.js";
import { invokeStep } from "./invoke.js";
import { runNode, type ActiveVisit, type NodeCall } from "./lifecycle.js";
import type { ExecutorRegistry } from "./registry.js";
import {
  ContainerLifecycle,
  outcomeFromError,
  type ExecutionOutcome,
} from "./container-execution.js";
import { cleanupMessage, type CleanupResult } from "./resources.js";

/** Runtime session for one run. It executes steps and expressions; it does not walk a workflow tree. */
export class Runtime {
  current: ActiveVisit | undefined;
  readonly lifecycle: ContainerLifecycle;

  constructor(
    readonly wf: WorkflowContext,
    readonly events: EventPublisher,
    readonly registry: ExecutorRegistry,
    readonly expressions: ExpressionEvaluator,
    readonly runSignal?: AbortSignal,
    private readonly projector?: RunStateProjector,
    lifecycle?: ContainerLifecycle,
  ) {
    this.lifecycle = lifecycle ?? new ContainerLifecycle(events, runSignal);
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

  async enterContainer(path: string): Promise<void> {
    await this.lifecycle.sync(path === "/" ? [] : path.slice(1).split("/"));
  }

  async leaveContainer(path: string): Promise<void> {
    const scopes = path === "/" ? [] : path.slice(1).split("/");
    const parent = scopes.slice(0, -1);
    await this.lifecycle.sync(parent);
  }

  async syncContainers(scopes: readonly string[]): Promise<void> {
    await this.lifecycle.sync(scopes);
  }

  async finishContainers(outcome: ExecutionOutcome = "succeeded", message?: string): Promise<CleanupResult> {
    return this.lifecycle.finish(outcome, message);
  }

  async failContainers(error: unknown): Promise<CleanupResult> {
    return this.lifecycle.finish(outcomeFromError(error, this.runSignal), error instanceof Error ? error.message : String(error));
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
