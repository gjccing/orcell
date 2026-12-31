export type ContextSnapshot = {
  input: Record<string, unknown>;
  nodes: Record<string, unknown>;
};

export type SnapshotKeys = { input: string[]; nodes: string[] };

export type Context = {
  setInput(name: string, value: unknown): void;
  setNodeResult(id: string, value: unknown): void;
  snapshot(keys?: SnapshotKeys): ContextSnapshot;
};

export function createContext(): Context {
  const input = new Map<string, unknown>();
  const nodes = new Map<string, unknown>();

  return {
    setInput(name, value) {
      input.set(name, cloneIsolated(value));
    },
    setNodeResult(id, value) {
      nodes.set(id, cloneIsolated(value));
    },
    snapshot(keys) {
      return {
        input: snapshotNamespace(input, keys?.input),
        nodes: snapshotNamespace(nodes, keys?.nodes),
      };
    },
  };
}

function snapshotNamespace(source: Map<string, unknown>, keys?: string[]): Record<string, unknown> {
  const snapshot = Object.create(null) as Record<string, unknown>;
  // Stored values were already checked for shared memory on insertion.
  for (const key of keys ?? source.keys()) {
    if (source.has(key)) snapshot[key] = copy(source.get(key));
  }
  return snapshot;
}

function copy(value: unknown): unknown {
  if (value === null) return value;
  switch (typeof value) {
    case "object":
    case "function":
    case "symbol":
      return structuredClone(value);
    default:
      return value;
  }
}

export function cloneIsolated(value: unknown): unknown {
  const cloned = copy(value);

  if (containsSharedMemory(cloned)) {
    throw new Error("Context data cannot contain shared memory");
  }

  return cloned;
}

function containsSharedMemory(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
): boolean {
  if (value === null || typeof value !== "object") {
    return false;
  }

  if (seen.has(value)) {
    return false;
  }
  seen.add(value);

  // On the clone, ordinary objects and arrays contain only own enumerable
  // data plus array length. Keep descriptor inspection for Error.cause etc.
  if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype) {
    for (const key of Object.keys(value)) {
      if (containsSharedMemory((value as Record<string, unknown>)[key], seen)) return true;
    }
    return false;
  }

  if (isSharedArrayBuffer(value) || isWebAssemblyMemory(value)) {
    return true;
  }

  // Cloned views contain only numeric elements. Inspect their backing store once.
  if (ArrayBuffer.isView(value)) {
    return isSharedArrayBuffer(value.buffer);
  }

  if (isMap(value)) {
    for (const [key, entry] of value) {
      if (containsSharedMemory(key, seen) || containsSharedMemory(entry, seen)) {
        return true;
      }
    }
    return false;
  }

  if (isSet(value)) {
    for (const entry of value) {
      if (containsSharedMemory(entry, seen)) {
        return true;
      }
    }
    return false;
  }

  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && "value" in descriptor) {
      if (containsSharedMemory(descriptor.value, seen)) {
        return true;
      }
    }
  }

  return false;
}

function isSharedArrayBuffer(value: object): boolean {
  return (
    value instanceof SharedArrayBuffer ||
    Object.prototype.toString.call(value) === "[object SharedArrayBuffer]"
  );
}

function isWebAssemblyMemory(value: object): boolean {
  return Object.prototype.toString.call(value) === "[object WebAssembly.Memory]";
}

function isMap(value: object): value is Map<unknown, unknown> {
  return (
    value instanceof Map ||
    Object.prototype.toString.call(value) === "[object Map]"
  );
}

function isSet(value: object): value is Set<unknown> {
  return (
    value instanceof Set ||
    Object.prototype.toString.call(value) === "[object Set]"
  );
}
