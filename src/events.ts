import type { Blob } from "node:buffer";
import { runInternal } from "./kernel/bootstrap.js";
import type { EventSink, NodeInfo, WorkflowEvent } from "./kernel/observability.js";
import { decodeReplay } from "./observability/steps.js";
import type { RunSnapshot } from "./observability/projector.js";

export { RunStateProjector, type RunSnapshot, type ContainerRecord, type TaskRecord } from "./observability/projector.js";
export type { WorkflowEvent, NodeInfo, EventSink };

type Listener = (event: WorkflowEvent) => void | Promise<void>;

/** Optional fan-out sink. Subscribers receive independent snapshots. */
export class EventPublisher implements EventSink {
  private readonly listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async write(event: WorkflowEvent): Promise<void> {
    const results = await Promise.allSettled(
      [...this.listeners].map(async listener => listener(structuredClone(event))),
    );
    const errors = results.filter(r => r.status === "rejected").map(r => r.reason);
    if (errors.length) throw new AggregateError(errors, "Event subscriber failed");
  }
}

/** Replay the selected run without loading the artifact or executing user code. */
export async function replayRunEvents(
  path: string,
  { runId, limit = Infinity }: { runId?: string; limit?: number } = {},
): Promise<RunSnapshot> {
  const data = await runInternal<Blob>(new URL("./observability/replay.gen.mjs", import.meta.url), { path, runId, limit });
  return decodeReplay(data);
}
