import {
  cloneIsolated,
  type Context,
  type ContextSnapshot,
} from "./context.js";

export type Evaluator = (
  environment: ContextSnapshot,
) => unknown | Promise<unknown>;

export async function evaluateExpression(
  context: Context,
  evaluator: Evaluator,
): Promise<unknown> {
  const result = await evaluator(context.snapshot());
  return cloneIsolated(result);
}
