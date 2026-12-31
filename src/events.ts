import type { TaskIdentity } from "./runtime/task.js";
import { createReadStream } from "node:fs";
import type { EventSink } from "./runtime/observability.js";
import type { DefinitionInfo, NodeInfo, WorkflowEvent } from "./runtime/observability.js";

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
type OutcomeCounts = {
  started: number;
  completed: number;
  failed: number;
  cancelled: number;
};

function counts(): OutcomeCounts {
  return { started: 0, completed: 0, failed: 0, cancelled: 0 };
}

type NodeState = NodeInfo & OutcomeCounts & {
  status: Status | "running" | "not-run";
  visits: number;
  active: number;
  lastTaskId?: string;
  failedTaskId?: string;
  firstError?: string;
};

type Execution = {
  status: Status | "running";
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  reason?: string;
};

export type TaskRecord = TaskIdentity & Execution & {
  parentTaskId?: string;
  committed: boolean;
  stepIdentity?: string;
  input?: unknown;
  output?: unknown;
  inputOmitted?: string;
  outputOmitted?: string;
};

export type ContainerRecord = Execution & DefinitionInfo & {
  instanceId: string;
  parentInstanceId?: string;
  taskId?: string;
  input?: unknown;
  inputOmitted?: string;
  outputStatus?: Execution["status"];
  returned: boolean;
};

// Active work is never evicted. Only finished records count towards the limit.
class Records<T extends Execution> {
  readonly active = new Map<string, T>();
  readonly finished: T[] = [];
  readonly totals = counts();

  start(id: string, record: T) {
    this.active.set(id, record);
    this.totals.started++;
  }

  finish(id: string, record: T, status: Status, event: WorkflowEvent, limit: number) {
    this.active.delete(id);
    this.totals[status]++;
    record.status = status;
    record.finishedAt = event.timestamp;
    if ("durationMs" in event) record.durationMs = event.durationMs;
    if (event.error !== undefined) record.error = event.error;
    if (event.reason !== undefined) record.reason = event.reason;
    if (limit > 0) {
      if (this.finished.length === limit) this.finished.shift();
      this.finished.push(record);
    }
  }

  list() {
    return [...this.finished, ...this.active.values()];
  }
}

export type RunSnapshot = {
  runId?: string;
  sourcePath?: string;
  programIdentity?: string;
  definitionIdentity?: string;
  sequence: number;
  status: Status | "running" | "unknown";
  nodes: NodeState[];
  tasks: TaskRecord[];
  containers: ContainerRecord[];
  totals: { tasks: OutcomeCounts; containers: OutcomeCounts };
  console: WorkflowEvent[];
  resources: WorkflowEvent[];
  history: WorkflowEvent[];
  truncated: boolean;
  terminal?: WorkflowEvent;
};

/** One projector per run. Limit only retained events, never visit counts. */
export class RunStateProjector {
  private readonly nodes = new Map<string, NodeState>();
  private readonly history: WorkflowEvent[] = [];
  private readonly tasks = new Records<TaskRecord>();
  private readonly containers = new Records<ContainerRecord>();
  private readonly console: WorkflowEvent[] = [];
  private readonly resources: WorkflowEvent[] = [];
  private readonly limit: number;
  private id?: string;
  private sourcePath?: string;
  private definitionIdentity?: string;
  private sequence = 0;
  private terminal?: WorkflowEvent;
  private status: RunSnapshot["status"] = "unknown";

  constructor({ limit = 64 }: { limit?: number } = {}) {
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new RangeError("Invalid history limit");
    }
    this.limit = limit;
  }

  private retain(history: WorkflowEvent[], event: WorkflowEvent) {
    if (this.limit === 0) return;
    if (history.length === this.limit) history.shift();
    history.push(event);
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
    this.retain(this.history, e);

    switch (e.type) {
      case "stdout":
      case "stderr":
        this.retain(this.console, e);
        break;
      case "resource.retained":
      case "resource.releasing":
      case "resource.released":
      case "resource.failed":
        this.retain(this.resources, e);
        break;
      case "container.started":
        this.containers.start(e.instanceId, {
          ...(e.definitionIdentity && { sourcePath: e.sourcePath, definitionIdentity: e.definitionIdentity }),
          instanceId: e.instanceId, parentInstanceId: e.parentInstanceId,
          taskId: e.taskId, status: "running", startedAt: e.timestamp, returned: false,
        });
        break;
      case "output.started":
      case "output.completed":
      case "output.cancelled":
      case "output.failed":
      case "container.returned":
      case "container.completed":
      case "container.cancelled":
      case "container.failed": {
        const record = this.containers.active.get(e.instanceId);
        if (!record) break;
        if (e.type === "container.returned") {
          record.returned = true;
        } else if (e.type.startsWith("output.")) {
          record.outputStatus = e.type === "output.started" ? "running" : e.type.slice(7) as Status;
        } else {
          this.containers.finish(e.instanceId, record, e.type.slice(10) as Status, e, this.limit);
        }
        break;
      }
      case "container.input": {
        const record = this.containers.active.get(e.instanceId);
        if (record && e.valuesOmitted) record.inputOmitted = e.omissionReason ?? "omitted";
        else if (record) record.input = e.input;
        break;
      }
      case "task.input":
      case "context.node.committed": {
        const record = this.tasks.active.get(e.taskId);
        if (record && e.type === "task.input") {
          if (e.valuesOmitted) record.inputOmitted = e.omissionReason ?? "omitted";
          else record.input = e.input;
        }
        if (record && e.type === "context.node.committed") record.committed = true;
        break;
      }
      case "workflow.started":
        this.status = "running";
        break;
      case "workflow.definition":
        this.sourcePath = e.sourcePath;
        this.definitionIdentity = e.definitionIdentity ?? e.programIdentity;
        for (const node of e.nodes) {
          this.nodes.set(node.nodeKey, { ...node, ...counts(), status: "not-run", visits: 0, active: 0 });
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
          ...counts(), status: "not-run", visits: 0, active: 0,
        };
        const active = this.tasks.active.get(e.taskId);
        const record: TaskRecord = active ?? {
          taskId: e.taskId, ownerInstanceId: e.ownerInstanceId, mode: e.mode,
          nodeKey: e.nodeKey, nodeKind: e.nodeKind, nodeId: e.nodeId,
          parentTaskId: e.parentTaskId, status: "running", committed: false,
        };
        node.lastTaskId = e.taskId;
        if (e.type === "task.started") {
          record.startedAt = e.timestamp;
          this.tasks.start(e.taskId, record);
          node.active++;
          node.started++;
          node.visits++;
        } else {
          const status = e.type.slice("task.".length) as Status;
          // Pending cancellations have no corresponding start.
          if (active) node.active--;
          node[status]++;
          if (status === "failed" && node.failedTaskId === undefined) {
            node.failedTaskId = e.taskId;
            node.firstError = e.error;
          }
          if (e.stepIdentity) record.stepIdentity = e.stepIdentity;
          if (e.valuesOmitted) record.outputOmitted = e.omissionReason ?? "omitted";
          else if ("output" in e) record.output = e.output;
          this.tasks.finish(e.taskId, record, status, e, this.limit);
        }
        // Fail-fast shutdown can cancel siblings after the original failure.
        node.status = node.failed ? "failed" : node.active ? "running" : record.status;
        this.nodes.set(e.nodeKey, node);
      }
    }
  }

  isTerminal(): boolean {
    return this.terminal !== undefined;
  }

  snapshot(): RunSnapshot {
    return structuredClone({
      runId: this.id, sourcePath: this.sourcePath, status: this.status,
      programIdentity: this.definitionIdentity, definitionIdentity: this.definitionIdentity,
      sequence: this.sequence, nodes: [...this.nodes.values()],
      tasks: this.tasks.list(), containers: this.containers.list(),
      totals: { tasks: this.tasks.totals, containers: this.containers.totals },
      console: this.console, resources: this.resources,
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
