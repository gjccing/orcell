const PLAIN_PROTOTYPES = new Set<unknown>([Object.prototype, null]);

function reject(label: string, detail: string): never {
  throw new Error(`${label} ${detail}`);
}

function isPlainJsonObject(value: object): boolean {
  return PLAIN_PROTOTYPES.has(Object.getPrototypeOf(value));
}

/** Clone a JSON value without coercion. Rejects functions, cycles, and non-JSON types. */
export function cloneJsonValue(value: unknown, label: string, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "boolean":
    case "string":
      return value;
    case "number":
      if (!Number.isFinite(value)) reject(label, "contains a non-finite number");
      return value;
    case "undefined":
      reject(label, "contains undefined");
    case "function":
      reject(label, "contains a function");
    case "symbol":
      reject(label, "contains a symbol");
    case "bigint":
      reject(label, "contains a bigint");
    case "object":
      break;
    default:
      reject(label, "is not a JSON value");
  }

  if (seen.has(value)) reject(label, "contains a circular reference");
  seen.add(value);

  if (Array.isArray(value)) {
    const cloned: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) reject(label, "contains a sparse array");
      cloned.push(cloneJsonValue(value[index], label, seen));
    }
    seen.delete(value);
    return cloned;
  }

  if (!isPlainJsonObject(value)) reject(label, "contains a non-plain object");
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined) reject(label, "contains undefined");
    cloned[key] = cloneJsonValue(item, label, seen);
  }
  seen.delete(value);
  return cloned;
}

export function assertJsonValue(value: unknown, label: string): void {
  cloneJsonValue(value, label);
}
