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

/** Runtime session for one run. It executes steps and expressions; it does not walk a workflow tree. */
export class Runtime {
  current: ActiveVisit | undefined;

  constructor(
    readonly wf: WorkflowContext,
    readonly events: EventPublisher,
    readonly registry: ExecutorRegistry,
    readonly expressions: ExpressionEvaluator,
    readonly signal?: AbortSignal,
    private readonly projector?: RunStateProjector,
  ) {}

  subscribe(listener: EventListener): () => void {
    return this.events.subscribe(listener);
  }

  getRunSnapshot(): RunSnapshot {
    return this.projector?.snapshot() ?? { status: "unknown", observed: true, nodes: [] };
  }

  runNode(call: NodeCall, body: () => Promise<void>): Promise<void> {
    return runNode(this, call, body);
  }

  invokeStep(step: Step): Promise<unknown> {
    return invokeStep(step, this);
  }

  evaluate(expression: string, scopes: readonly string[] = []): Promise<unknown> {
    throwIfAborted(this.signal);
    return this.expressions.evaluate(expression, this.wf, scopes, {
      nodeId: this.current?.nodeId,
      visitId: this.current?.visitId,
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
}
