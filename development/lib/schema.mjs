import Ajv from "ajv";

const ajv = new Ajv({
  strict: true,
  allErrors: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  validateSchema: true,
});

export function compileCallerSchema(schema) {
  if (schema === undefined) {
    return { ok: true, validate: null };
  }

  if (
    schema === null ||
    Array.isArray(schema) ||
    (typeof schema !== "object" && typeof schema !== "boolean")
  ) {
    return { ok: false, detail: "invalid_schema" };
  }

  try {
    if (!ajv.validateSchema(schema)) {
      return { ok: false, detail: "invalid_schema" };
    }
    return { ok: true, validate: ajv.compile(schema) };
  } catch {
    return { ok: false, detail: "unsupported_schema" };
  }
}

export function validateAgainstSchema(validate, value) {
  if (validate === null) {
    return { ok: true, output: value };
  }
  if (validate(value)) {
    return { ok: true, output: value };
  }
  return { ok: false, detail: "invalid_structured_output" };
}
