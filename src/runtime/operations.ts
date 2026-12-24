import { cloneRuntimeValue } from "../json.js";
import type { ContextOperation } from "./executor.js";

/** Accept only worker state operations that the host can replay onto the owning context. */
export function validatedOperations(operations: unknown): ContextOperation[] {
  if (operations === undefined) return [];
  if (!Array.isArray(operations)) throw new Error("Worker operations must be an array");
  const accepted: ContextOperation[] = [];
  for (const operation of operations) {
    if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
      throw new Error("Worker operation is invalid");
    }
    const method = (operation as ContextOperation).method;
    const key = (operation as ContextOperation).key;
    if (method !== "getState" && method !== "setState") {
      throw new Error(`Worker operation '${String(method)}' is not allowed`);
    }
    if (typeof key !== "string" || key === "") {
      throw new Error("Worker operation key is invalid");
    }
    const value = "value" in operation ? (operation as ContextOperation).value : undefined;
    accepted.push({
      method,
      key,
      ...("value" in operation
        ? { value: value === undefined ? undefined : cloneRuntimeValue(value, `Worker operation ${accepted.length}`) }
        : {}),
    });
  }
  return accepted;
}

export function replayStateReads(
  wf: { getState(path: string, scopes?: readonly string[]): unknown },
  operations: unknown,
  scopes: readonly string[],
  allowWrites = true,
): void {
  for (const operation of validatedOperations(operations)) {
    if (operation.method === "setState" && !allowWrites) {
      throw new Error("Expression cannot report a state write");
    }
    if (operation.method === "getState") wf.getState(operation.key, scopes);
  }
}
