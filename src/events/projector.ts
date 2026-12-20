import type { EventSink, ExecutionEvent, NodeStatus, RunStatus, TerminalStatus } from "./types.js";

export interface AttemptRecord {
  attemptId?: string;
  attempt: number;
  status: TerminalStatus | "running";
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface VisitRecord {
  visitId?: string;
  status: NodeStatus;
  startedAt?: string;
  finishedAt?: string;
  duration?: number;
  error?: string;
  attempts: AttemptRecord[];
  returnValue?: unknown;
}

export interface NodeRecord {
  nodeId: string;
  status: NodeStatus;
  visitCount: number;
  currentAttempt?: number;
  startedAt?: string;
  finishedAt?: string;
  duration?: number;
  latestError?: string;
  latestReturn?: unknown;
  visits: VisitRecord[];
}

export interface RunSnapshot {
  runId?: string;
  status: RunStatus | "unknown";
  terminal?: TerminalStatus;
  nodes: NodeRecord[];
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Derives run status from events. It does not execute a workflow or change context. */
export class RunStateProjector implements EventSink {
  private runId: string | undefined;
  private status: RunStatus | "unknown" = "unknown";
  private terminal: TerminalStatus | undefined;
  private readonly nodes = new Map<string, NodeRecord>();

  write(event: ExecutionEvent): Promise<void> {
    this.apply(event);
    return Promise.resolve();
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  apply(event: ExecutionEvent): void {
    this.runId ??= event.runId;
    if (event.type === "run-start") this.status = "running";
    if (event.type === "run-end" && !this.terminal) {
      this.status = "succeeded";
      this.terminal = "succeeded";
    }
    if (event.type === "run-error" && !this.terminal) {
      this.status = "failed";
      this.terminal = "failed";
    }
    if (event.type === "run-cancelled" && !this.terminal) {
      this.status = "cancelled";
      this.terminal = "cancelled";
    }
    const nodeId = event.nodeId;
    if (!nodeId) return;
    const node = this.node(nodeId);
    if (event.type === "cell-start") {
      node.status = "running";
      node.startedAt = event.timestamp;
      node.finishedAt = undefined;
      node.duration = undefined;
      node.visitCount += 1;
      node.visits.push({
        visitId: event.visitId,
        status: "running",
        startedAt: event.timestamp,
        attempts: [],
      });
    }
    if (event.type === "cell-end") {
      const visit = node.visits.at(-1);
      node.status = event.payload.status;
      node.finishedAt = event.timestamp;
      node.duration = event.payload.duration;
      if (event.payload.message) node.latestError = event.payload.message;
      if (visit) {
        visit.status = event.payload.status;
        visit.finishedAt = event.timestamp;
        visit.duration = event.payload.duration;
        if (event.payload.message) visit.error = event.payload.message;
      }
    }
    if (event.type === "attempt-start") {
      node.status = "running";
      node.currentAttempt = event.payload.attempt;
      const visit = node.visits.at(-1);
      visit?.attempts.push({
        attemptId: event.attemptId,
        attempt: event.payload.attempt,
        status: "running",
        startedAt: event.timestamp,
      });
    }
    if (event.type === "attempt-end") {
      const visit = node.visits.at(-1);
      const attempt = visit?.attempts.at(-1);
      if (attempt && attempt.status === "running") {
        attempt.status = event.payload.status;
        attempt.finishedAt = event.timestamp;
        if (event.payload.message) attempt.error = event.payload.message;
      }
      if (event.payload.status === "failed" && event.payload.message) node.latestError = event.payload.message;
    }
    if (event.type === "return") {
      node.latestReturn = event.payload.value;
      const visit = node.visits.at(-1);
      if (visit) visit.returnValue = event.payload.value;
    }
  }

  snapshot(): RunSnapshot {
    return clone({
      runId: this.runId,
      status: this.status,
      terminal: this.terminal,
      nodes: [...this.nodes.values()],
    });
  }

  nodeStatus(nodeId: string): NodeRecord {
    return clone(this.nodes.get(nodeId) ?? {
      nodeId,
      status: "not-run",
      visitCount: 0,
      visits: [],
    });
  }

  private node(nodeId: string): NodeRecord {
    let record = this.nodes.get(nodeId);
    if (!record) {
      record = { nodeId, status: "not-run", visitCount: 0, visits: [] };
      this.nodes.set(nodeId, record);
    }
    return record;
  }
}
