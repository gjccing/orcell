import { createReadStream } from "node:fs";
import type { EventSink } from "./runtime/observability.js";
import type { NodeInfo, WorkflowEvent } from "./runtime/observability.js";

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

type Status = "completed" | "failed" | "cancelled";
type NodeState = NodeInfo & {
  status: Status | "running" | "not-run";
  visits: number;
  active: number;
  lastTaskId?: string;
};

export type RunSnapshot = {
  runId?: string;
  sourcePath?: string;
  programIdentity?: string;
  sequence: number;
  status: Status | "running" | "unknown";
  nodes: NodeState[];
  history: WorkflowEvent[];
  truncated: boolean;
  terminal?: WorkflowEvent;
};

/** One projector per run. Limit only retained events, never visit counts. */
export class RunStateProjector {
  private readonly nodes = new Map<string, NodeState>();
  private readonly history: WorkflowEvent[] = [];
  private readonly limit: number;
  private id?: string;
  private sourcePath?: string;
  private programIdentity?: string;
  private sequence = 0;
  private terminal?: WorkflowEvent;
  private status: RunSnapshot["status"] = "unknown";

  constructor({ limit = 64 }: { limit?: number } = {}) {
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new RangeError("Invalid history limit");
    }
    this.limit = limit;
  }

  apply(event: WorkflowEvent): void {
    if (this.id && this.id !== event.runId) throw new Error("Mixed run IDs");
    if (this.terminal) throw new Error("Event after workflow termination");
    if (event.sequence !== this.sequence + 1) throw new Error("Invalid event sequence");
    if (this.sequence === 0 && event.type !== "workflow.started") {
      throw new Error("Missing workflow start");
    }
    if (this.sequence !== 0 && event.type === "workflow.started") {
      throw new Error("Duplicate workflow start");
    }
    const e = structuredClone(event);
    this.id = e.runId;
    this.sequence = e.sequence;
    if (this.limit > 0) {
      if (this.history.length === this.limit) this.history.shift();
      this.history.push(e);
    }

    switch (e.type) {
      case "workflow.started":
        this.status = "running";
        break;
      case "workflow.definition":
        this.sourcePath = e.sourcePath;
        this.programIdentity = e.programIdentity;
        for (const node of e.nodes) {
          this.nodes.set(node.nodeKey, { ...node, status: "not-run", visits: 0, active: 0 });
        }
        break;
      case "workflow.completed":
      case "workflow.failed":
      case "workflow.cancelled":
        this.status = e.type.slice("workflow.".length) as Status;
        this.terminal = e;
        break;
      case "task.started":
      case "task.completed":
      case "task.failed":
      case "task.cancelled": {
        const node: NodeState = this.nodes.get(e.nodeKey) ?? {
          nodeKey: e.nodeKey, nodeKind: e.nodeKind, nodeId: e.nodeId,
          status: "not-run", visits: 0, active: 0,
        };
        node.lastTaskId = e.taskId;
        if (e.type === "task.started") {
          node.active++;
          node.visits++;
        } else if (e.durationMs !== undefined) {
          // A pending task may be cancelled without a matching start.
          node.active--;
        }
        node.status = node.active > 0 ? "running" : e.type.slice("task.".length) as Status;
        this.nodes.set(e.nodeKey, node);
      }
    }
  }

  snapshot(): RunSnapshot {
    return structuredClone({
      runId: this.id, sourcePath: this.sourcePath, status: this.status,
      programIdentity: this.programIdentity,
      sequence: this.sequence, nodes: [...this.nodes.values()],
      history: this.history, truncated: this.sequence > this.history.length,
      terminal: this.terminal,
    });
  }
}

/** Replay the selected run without loading the artifact or executing user code. */
export async function replayRunEvents(
  path: string,
  { runId, limit = Infinity }: { runId?: string; limit?: number } = {},
): Promise<RunSnapshot> {
  const projector = new RunStateProjector({ limit });
  const input = createReadStream(path, { encoding: "utf8" });
  let line = 0;
  let found = false;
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
    found = true;
  }

  let remainder = "";
  for await (const chunk of input) {
    const lines = (remainder + chunk).split("\n");
    remainder = lines.pop()!;
    for (const raw of lines) applyLine(raw);
  }
  applyLine(remainder, true);
  if (!found && runId !== undefined) throw new Error("Run ID not found");
  const result = projector.snapshot();
  if (!result.terminal) result.status = "unknown";
  return result;
}
