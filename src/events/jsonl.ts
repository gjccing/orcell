import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { workflowDir } from "../runtime/paths.js";
import type { EventSink, ExecutionEvent } from "./types.js";

/** Append-only JSONL history for one run. Values can include sensitive workflow data. */
export class JsonlEventSink implements EventSink {
  readonly path: string;
  private pending: Promise<void> = Promise.resolve();

  constructor(path?: string) {
    if (path) {
      this.path = path;
    } else {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      this.path = join(workflowDir(), `${stamp}-${randomUUID().slice(0, 8)}.log`);
    }
  }

  write(event: ExecutionEvent): Promise<void> {
    this.pending = this.pending.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, `${JSON.stringify(event)}\n`);
    });
    return this.pending;
  }

  flush(): Promise<void> {
    return this.pending;
  }
}
