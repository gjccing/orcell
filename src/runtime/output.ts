import { Ajv } from "ajv";
import type { Step } from "../core/types.js";

function compiler(): Ajv {
  return new Ajv({ allErrors: true });
}

/** Reject a value that is not a legal JSON Schema. Independent of executor kind. */
export function validateOutputSchema(schema: unknown, stepName = "step"): void {
  try {
    compiler().compile(schema as object);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Step '${stepName}' has an invalid output schema: ${message}`);
  }
}

/** Validate an executor result against a JSON Schema. Independent of executor kind. */
export function validateOutput(schema: unknown, value: unknown, stepName = "step"): void {
  const validate = compiler().compile(schema as object);
  if (!validate(value)) {
    throw new Error(`Step '${stepName}' output does not match schema: ${JSON.stringify(validate.errors)}`);
  }
}

export function validateStepOutput(step: Step, value: unknown): void {
  if (step.output === undefined) return;
  validateOutput(step.output.schema, value, step.name);
}
