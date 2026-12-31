import { cloneIsolated } from "./context.js";
import type { StepFunction } from "./function-loader.js";
import type { InputValues } from "./input-output.js";

export async function executeStep(
  step: StepFunction,
  input: InputValues,
): Promise<unknown> {
  const isolatedInput = cloneIsolated(input) as InputValues;
  const result = await step(isolatedInput);
  return cloneIsolated(result);
}
