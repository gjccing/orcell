const PLAIN_PROTOTYPES = new Set<unknown>([Object.prototype, null]);

function reject(label: string, detail: string): never {
  throw new Error(`${label} ${detail}`);
}

function isPlainJsonObject(value: object): boolean {
  return PLAIN_PROTOTYPES.has(Object.getPrototypeOf(value));
}

/** Create an own enumerable data property, including reserved keys such as `__proto__`. */
export function defineOwn(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function assertJsonProperty(value: object, key: string | symbol, label: string): PropertyDescriptor {
  if (typeof key === "symbol") reject(label, "contains a symbol-keyed property");
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) reject(label, `is missing property '${key}'`);
  if (descriptor.get || descriptor.set) reject(label, "contains an accessor property");
  if (!descriptor.enumerable) reject(label, "contains a non-enumerable property");
  return descriptor;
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

  if (Object.getOwnPropertySymbols(value).length > 0) reject(label, "contains a symbol-keyed property");

  if (Array.isArray(value)) {
    const cloned: unknown[] = [];
    const names = Object.getOwnPropertyNames(value);
    for (const name of names) {
      if (name === "length") continue;
      const index = Number(name);
      if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== name) {
        reject(label, "contains an extra array property");
      }
    }
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) reject(label, "contains a sparse array");
      const descriptor = assertJsonProperty(value, String(index), label);
      cloned.push(cloneJsonValue(descriptor.value, `${label}[${index}]`, seen));
    }
    seen.delete(value);
    return cloned;
  }

  if (!isPlainJsonObject(value)) reject(label, "contains a non-plain object");
  const cloned: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = assertJsonProperty(value, key, label);
    if (descriptor.value === undefined) reject(`${label}.${key}`, "contains undefined");
    defineOwn(cloned, key, cloneJsonValue(descriptor.value, `${label}.${key}`, seen));
  }
  seen.delete(value);
  return cloned;
}

export function assertJsonValue(value: unknown, label: string): void {
  cloneJsonValue(value, label);
}

/** Preserve a missing runtime value. Defined values must still be strict JSON. */
export function cloneOptionalJsonValue(value: unknown, label: string): unknown {
  if (value === undefined) return undefined;
  return cloneJsonValue(value, label);
}

/**
 * Clone a runtime boundary value.
 * `undefined` is preserved. Other non-JSON values are rejected.
 * Reserved keys stay own properties.
 */
export function cloneRuntimeValue(value: unknown, label: string, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) reject(label, "contains a non-finite number");
    return value;
  }
  if (typeof value !== "object") return cloneJsonValue(value, label, seen);
  if (seen.has(value)) reject(label, "contains a circular reference");
  seen.add(value);
  if (Object.getOwnPropertySymbols(value).length > 0) reject(label, "contains a symbol-keyed property");
  if (Array.isArray(value)) {
    const cloned: unknown[] = [];
    const names = Object.getOwnPropertyNames(value);
    for (const name of names) {
      if (name === "length") continue;
      const index = Number(name);
      if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== name) {
        reject(label, "contains an extra array property");
      }
    }
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) reject(label, "contains a sparse array");
      const descriptor = assertJsonProperty(value, String(index), label);
      cloned.push(cloneRuntimeValue(descriptor.value, `${label}[${index}]`, seen));
    }
    seen.delete(value);
    return cloned;
  }
  if (!isPlainJsonObject(value)) reject(label, "contains a non-plain object");
  const cloned: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = assertJsonProperty(value, key, label);
    defineOwn(cloned, key, cloneRuntimeValue(descriptor.value, `${label}.${key}`, seen));
  }
  seen.delete(value);
  return cloned;
}

/** Clone a record. `undefined` values stay present when the runtime contract allows them. */
export function cloneJsonRecord(
  record: Record<string, unknown> | undefined,
  label: string,
  allowUndefined = false,
): Record<string, unknown> {
  const cloned: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(record ?? {})) {
    const descriptor = Object.getOwnPropertyDescriptor(record ?? {}, key);
    if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable) {
      throw new Error(`${label}.${key} is not a JSON data property`);
    }
    const value = descriptor.value;
    defineOwn(
      cloned,
      key,
      allowUndefined ? cloneRuntimeValue(value, `${label}.${key}`) : cloneJsonValue(value, `${label}.${key}`),
    );
  }
  return cloned;
}
