import { readFile } from "node:fs/promises";
import { EVENT_SCHEMA_VERSION, type ExecutionEvent } from "./types.js";
import { RunStateProjector, type RunSnapshot } from "./projector.js";

export function parseEventLog(text: string): ExecutionEvent[] {
  const lines = text.split("\n");
  const events: ExecutionEvent[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      const event = JSON.parse(line) as ExecutionEvent;
      if (event.schemaVersion !== EVENT_SCHEMA_VERSION) {
        throw new Error(`Unsupported event schema '${String(event.schemaVersion)}'`);
      }
      events.push(event);
    } catch (error) {
      if (index === lines.length - 1) break;
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
  let previous = 0;
  let runId: string | undefined;
  for (const event of events) {
    if (runId && event.runId !== runId) throw new Error("Event log mixes run ids");
    runId = event.runId;
    if (event.sequence <= previous) throw new Error("Event log sequence is not increasing");
    previous = event.sequence;
  }
  return events;
}

export function projectEvents(events: readonly ExecutionEvent[]): RunSnapshot {
  const projector = new RunStateProjector({ history: "full" });
  for (const event of events) projector.apply(event);
  return projector.snapshot();
}

export async function replayRunEvents(path: string): Promise<RunSnapshot> {
  const text = await readFile(path, "utf8");
  return projectEvents(parseEventLog(text));
}
