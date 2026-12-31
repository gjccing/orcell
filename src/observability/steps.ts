import { serialize } from "node:v8";
import { createReadStream } from "node:fs";
import { RunStateProjector } from "./projector.js";

// The decoder and projector share a single ordered pass. A finite history
// must never require materializing the log or passing a stream between tasks.
export async function projectLog({ path, runId, limit }: {
  path: string; runId?: string; limit: number;
}) {
  const projector = new RunStateProjector({ limit });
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
  // Preserve aliases and undefined fields without traversing the full
  // history again for every task, publication and selection check.
  const snapshot = projector.snapshot();
  return {
    sequence: snapshot.sequence,
    terminalStatus: snapshot.terminal && snapshot.status,
    data: serialize(snapshot),
  };
}

export function requireSelection({ runId, sequence }: { runId?: string; sequence: number }) {
  if (runId !== undefined && !sequence) throw new Error("Run ID not found");
}
