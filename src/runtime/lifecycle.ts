import type { NodeIdentity } from "../core/types.js";
import { loggedScope, newVisitId, stableNodeId } from "../events/identity.js";
import type { EventPublisher } from "../events/publisher.js";
import type { TerminalStatus } from "../events/types.js";
import { CancelledError, asError, isCancelled, throwIfAborted } from "./errors.js";

export { loggedScope };

export interface NodeCall {
  kind: string;
  identity: NodeIdentity;
  scopes: readonly string[];
  name?: string;
  cell?: string;
}

export interface ActiveVisit {
  nodeId: string;
  visitId: string;
  kind: string;
  scopes: readonly string[];
  name?: string;
  cell?: string;
}

export interface VisitHost {
  events: EventPublisher;
  signal?: AbortSignal;
  current?: ActiveVisit;
}

/** One node visit. `cell-end` records status and elapsed milliseconds. */
export async function runNode(host: VisitHost, call: NodeCall, body: () => Promise<void>): Promise<void> {
  throwIfAborted(host.signal);
  const nodeId = stableNodeId(call.identity, call.kind);
  const visitId = newVisitId();
  const visit: ActiveVisit = {
    nodeId,
    visitId,
    kind: call.kind,
    scopes: call.scopes,
    name: call.name,
    cell: call.cell,
  };
  const previous = host.current;
  host.current = visit;
  const started = Date.now();
  const scope = loggedScope(call.scopes);
  await host.events.publish({
    type: "cell-start",
    nodeId,
    visitId,
    payload: {
      kind: call.kind,
      scope,
      ...(call.name ? { name: call.name } : {}),
      ...(call.cell ? { cell: call.cell } : {}),
    },
  });
  let status: TerminalStatus = "succeeded";
  let message: string | undefined;
  try {
    await body();
    throwIfAborted(host.signal);
  } catch (error) {
    status = isCancelled(error) || host.signal?.aborted ? "cancelled" : "failed";
    message = asError(error).message;
    throw error;
  } finally {
    host.current = previous;
    await host.events.publish({
      type: "cell-end",
      nodeId,
      visitId,
      payload: {
        kind: call.kind,
        scope,
        status,
        duration: Date.now() - started,
        ...(call.name ? { name: call.name } : {}),
        ...(call.cell ? { cell: call.cell } : {}),
        ...(message ? { message } : {}),
      },
    });
  }
}

export function cancelledIfAborted(signal?: AbortSignal, error?: unknown): Error | undefined {
  if (signal?.aborted || isCancelled(error)) return new CancelledError();
  return undefined;
}
