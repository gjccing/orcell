import type { ValidateFunction } from "ajv";

function pointer(parent: string, key: string) {
  return parent + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function bindingLabel(source: string, kind: string, binding: {
  name?: string; location?: { line: number; column: number };
}) {
  const at = binding.location ? `:${binding.location.line}:${binding.location.column}` : "";
  return `${source}${at} ${kind} ${binding.name ?? "(unnamed)"}`;
}

// A JSON number is finite. Repeated subtrees are valid values, cycles are not.
function checkJson(value: unknown, path: string, ancestors: Set<object>, label: string): void {
  if (value === null || typeof value === "boolean" || typeof value === "string"
    || (typeof value === "number" && Number.isFinite(value))) return;
  function fail(reason: string): never {
    throw new Error(`${label} at ${path}: ${reason}`);
  }
  if (typeof value !== "object" || value === null) return fail("expected JSON data");
  if (ancestors.has(value)) return fail("cyclic JSON value");
  ancestors.add(value);
  if (Array.isArray(value)) {
    if (Reflect.ownKeys(value).length !== value.length + 1) return fail("expected a dense JSON array");
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (!descriptor?.enumerable || !("value" in descriptor)) return fail("expected a dense JSON array");
      checkJson(descriptor.value, path + "/" + i, ancestors, label);
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return fail("expected a JSON object");
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") return fail("expected string JSON property names");
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      const field = pointer(path, key);
      if (!descriptor.enumerable || !("value" in descriptor)) {
        throw new Error(`${label} at ${field}: expected a JSON data property`);
      }
      checkJson(descriptor.value, field, ancestors, label);
    }
  }
  ancestors.delete(value);
}

export function checkJsonInput(value: unknown, label: string) {
  checkJson(value, "#", new Set(), label);
}

export function dataContract(validate: ValidateFunction, label: string) {
  return (value: unknown): void => {
    checkJsonInput(value, label);
    if (validate(value)) return;
    const error = validate.errors![0];
    const field = error.params.missingProperty ?? error.params.additionalProperty;
    const path = "#" + error.instancePath;
    throw new Error(`${label} at ${field === undefined ? path : pointer(path, field)}: ${error.message ?? error.keyword}`);
  };
}
