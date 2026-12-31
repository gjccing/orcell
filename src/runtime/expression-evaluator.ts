import {
  cloneIsolated,
  type Context,
  type ContextSnapshot,
  type SnapshotKeys,
} from "./context.js";

export type Evaluator = (
  environment: ContextSnapshot,
) => unknown | Promise<unknown>;

export async function evaluateExpression(
  context: Context,
  evaluator: Evaluator,
  keys?: SnapshotKeys,
  validate?: (value: unknown) => void,
): Promise<unknown> {
  const result = await evaluator(context.snapshot(keys));
  validate?.(result);
  return cloneIsolated(result);
}
