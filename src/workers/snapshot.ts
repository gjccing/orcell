import { cloneJsonRecord, cloneJsonValue, cloneRuntimeValue } from "../json.js";
import type { ContextSnapshot } from "./types.js";

/** Isolated, serializable worker snapshot. Does not share host context references. */
export function cloneContextSnapshot(snapshot: ContextSnapshot): ContextSnapshot {
  const trigger = snapshot.trigger
    ? {
      id: snapshot.trigger.id,
      type: snapshot.trigger.type,
      timestamp: snapshot.trigger.timestamp,
      payload: cloneJsonValue(snapshot.trigger.payload, "Worker snapshot trigger payload"),
      ...(snapshot.trigger.metadata
        ? { metadata: cloneJsonRecord(snapshot.trigger.metadata, "Worker snapshot trigger metadata", true) }
        : {}),
    }
    : undefined;
  return {
    scopes: [...snapshot.scopes],
    states: snapshot.states.map((scope, index) => cloneJsonRecord(scope, `Worker snapshot state ${index}`, true)),
    returns: Object.fromEntries(
      Object.entries(snapshot.returns).map(([name, values]) => [
        name,
        values.map((value, index) => cloneRuntimeValue(value, `Worker snapshot return ${name}[${index}]`)),
      ]),
    ),
    args: [...snapshot.args],
    inputs: cloneJsonRecord(snapshot.inputs, "Worker snapshot input", true),
    ...(trigger ? { trigger } : {}),
  };
}

export function snapshotsShareReference(left: ContextSnapshot, right: ContextSnapshot): boolean {
  return left === right || left.states === right.states || left.inputs === right.inputs || left.returns === right.returns;
}
