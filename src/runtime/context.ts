export type ContextSnapshot = {
  input: Record<string, unknown>;
  nodes: Record<string, unknown>;
};

export type Context = {
  setInput(name: string, value: unknown): void;
  setNodeResult(id: string, value: unknown): void;
  snapshot(): ContextSnapshot;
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
    snapshot() {
      return {
        input: snapshotNamespace(input),
        nodes: snapshotNamespace(nodes),
      };
    },
  };
}

function snapshotNamespace(source: Map<string, unknown>): Record<string, unknown> {
  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of source) {
    snapshot[key] = cloneIsolated(value);
  }
  return snapshot;
}

function cloneIsolated(value: unknown): unknown {
  if (containsSharedMemory(value)) {
    throw new Error("Context data cannot contain shared memory");
  }

  return structuredClone(value);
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

  if (value instanceof SharedArrayBuffer) {
    return true;
  }

  if (ArrayBuffer.isView(value) && value.buffer instanceof SharedArrayBuffer) {
    return true;
  }

  if (value instanceof Map) {
    for (const [key, entry] of value) {
      if (containsSharedMemory(key, seen) || containsSharedMemory(entry, seen)) {
        return true;
      }
    }
    return false;
  }

  if (value instanceof Set) {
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
