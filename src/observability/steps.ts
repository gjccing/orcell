import { Blob } from "node:buffer";
import { deserialize, serialize } from "node:v8";
import { createReadStream } from "node:fs";
import { RunProjection, type RunSnapshot } from "./projector.js";

// The decoder and projector share a single ordered pass. A finite history
// must never require materializing the log or passing a stream between tasks.
export async function projectLog({ path, runId, limit, incompleteStatus }: {
  path: string; runId?: string; limit: number; incompleteStatus: RunSnapshot["status"];
}) {
  const projector = new RunProjection({ limit });
  const input = createReadStream(path, { encoding: "utf8" });
  let line = 0;
  function applyLine(raw: string, trailing = false) {
    line++;
    if (!raw.trim()) return;
    let event;
    try {
      event = JSON.parse(raw);
    } catch (error) {
      // A crash can leave the very last write incomplete.
      if (trailing) return;
      throw new Error(`Invalid JSON at line ${line}`, { cause: error });
    }
    if (!event || typeof event.runId !== "string" || typeof event.type !== "string") {
      throw new Error(`Invalid event at line ${line}`);
    }
    if (runId !== undefined && event.runId !== runId) return;
    // The original rewrite emitted unversioned workflow/task events.
    if (event.schemaVersion !== undefined && event.schemaVersion !== 2) {
      throw new Error(`Unsupported event schema at line ${line}`);
    }
    projector.apply({ schemaVersion: 2, ...event });
  }

  let remainder = "";
  for await (const chunk of input) {
    const lines = (remainder + chunk).split("\n");
    remainder = lines.pop()!;
    for (const raw of lines) applyLine(raw);
  }
  applyLine(remainder, true);
  const snapshot = projector.snapshot();
  if (runId !== undefined && !snapshot.sequence) throw new Error("Run ID not found");
  if (!snapshot.terminal) snapshot.status = incompleteStatus;

  // Cloning a Blob preserves its immutable backing bytes. Each consumer
  // can only read a copy, and no workflow task can mutate retained history.
  return new Blob([serialize(snapshot)]);
}

export async function decodeReplay(data: Blob): Promise<RunSnapshot> {
  return deserialize(new Uint8Array(await data.arrayBuffer()));
}
