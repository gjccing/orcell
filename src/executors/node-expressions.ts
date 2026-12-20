import type { PreparedEnvironment } from "../loaders/environment.js";
import type { WorkflowContext } from "../runtime/context.js";
import type { ExpressionEvaluator } from "../runtime/executor.js";
import { evaluateExpressionLine } from "../runtime/expression.js";

/** Current JavaScript/TypeScript expression host. Other languages can supply another evaluator. */
export class NodeExpressionEvaluator implements ExpressionEvaluator {
  constructor(private readonly environment: PreparedEnvironment) {}

  evaluate(expression: string, wf: WorkflowContext, scopes: readonly string[]): Promise<unknown> {
    return evaluateExpressionLine(expression, wf, this.environment, scopes);
  }
}
