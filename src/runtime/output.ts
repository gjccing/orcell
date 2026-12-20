import { Ajv } from "ajv";
import type { Step } from "../core/types.js";

/** Validate an executor result against a JSON Schema. Independent of executor kind. */
export function validateOutput(schema: unknown, value: unknown, stepName = "step"): void {
  const validate = new Ajv({ allErrors: true }).compile(schema as object);
  if (!validate(value)) {
    throw new Error(`Step '${stepName}' output does not match schema: ${JSON.stringify(validate.errors)}`);
  }
}

export function validateStepOutput(step: Step, value: unknown): void {
  if (step.output === undefined) return;
  validateOutput(step.output.schema, value, step.name);
}
