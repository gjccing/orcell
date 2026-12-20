import type { Step } from "../core/types.js";
import type { WorkflowContext } from "./context.js";
import type { ExpressionEvaluator, RuntimeLogger } from "./executor.js";
import { invokeStep } from "./invoke.js";
import type { ExecutorRegistry } from "./registry.js";

/** Runtime session for one run. It executes steps and expressions; it does not walk a workflow tree. */
export class Runtime {
  constructor(
    readonly wf: WorkflowContext,
    readonly logger: RuntimeLogger,
    readonly registry: ExecutorRegistry,
    readonly expressions: ExpressionEvaluator,
  ) {}

  invokeStep(step: Step): Promise<unknown> {
    return invokeStep(step, this);
  }

  evaluate(expression: string, scopes: readonly string[] = []): Promise<unknown> {
    return this.expressions.evaluate(expression, this.wf, scopes);
  }
}
