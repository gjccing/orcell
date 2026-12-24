import { cloneJsonValue } from "../triggers/json.js";
import type { ContextSnapshot } from "./types.js";

function cloneSnapshotValue(value: unknown, label: string): unknown {
  if (value === undefined) return undefined;
  return cloneJsonValue(value, label);
}

function cloneRecord(record: Record<string, unknown> | undefined, label: string): Record<string, unknown> {
  const cloned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record ?? {})) {
    if (value === undefined) {
      cloned[key] = undefined;
      continue;
    }
    cloned[key] = cloneSnapshotValue(value, `${label}.${key}`);
  }
  return cloned;
}

/** Isolated, serializable worker snapshot. Does not share host context references. */
export function cloneContextSnapshot(snapshot: ContextSnapshot): ContextSnapshot {
  const trigger = snapshot.trigger
    ? {
      id: snapshot.trigger.id,
      type: snapshot.trigger.type,
      timestamp: snapshot.trigger.timestamp,
      payload: cloneSnapshotValue(snapshot.trigger.payload, "Worker snapshot trigger payload"),
      ...(snapshot.trigger.metadata
        ? { metadata: cloneRecord(snapshot.trigger.metadata, "Worker snapshot trigger metadata") }
        : {}),
    }
    : undefined;
  return {
    scopes: [...snapshot.scopes],
    states: snapshot.states.map((scope, index) => cloneRecord(scope, `Worker snapshot state ${index}`)),
    returns: Object.fromEntries(
      Object.entries(snapshot.returns).map(([name, values]) => [
        name,
        values.map((value, index) => cloneSnapshotValue(value, `Worker snapshot return ${name}[${index}]`)),
      ]),
    ),
    args: [...snapshot.args],
    inputs: cloneRecord(snapshot.inputs, "Worker snapshot input"),
    ...(trigger ? { trigger } : {}),
  };
}

export function snapshotsShareReference(left: ContextSnapshot, right: ContextSnapshot): boolean {
  return left === right || left.states === right.states || left.inputs === right.inputs || left.returns === right.returns;
}
