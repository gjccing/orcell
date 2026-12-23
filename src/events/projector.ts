import type { EventSink, ExecutionEvent, NodeCatalogEntry, NodeStatus, RunStatus, TerminalStatus } from "./types.js";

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
  kind?: string;
  scope?: string;
  name?: string;
  cell?: string;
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

export interface ContainerInstanceRecord {
  instanceId: string;
  executionId: string;
  parentInstanceId?: string;
  status: "running" | "succeeded" | "failed" | "cancelled" | "timed-out";
  startedAt?: string;
  finishedAt?: string;
  duration?: number;
  error?: string;
  output?: {
    status: "running" | "evaluated" | "failed" | "cancelled" | "committed";
    value?: unknown;
    error?: string;
  };
}

export interface ContainerExecutionRecord {
  executionId: string;
  definitionPath: string;
  parentExecutionId?: string;
  parentInstanceId?: string;
  status: "running" | "succeeded" | "failed" | "cancelled" | "timed-out";
  startedAt?: string;
  finishedAt?: string;
  duration?: number;
  error?: string;
  instances: ContainerInstanceRecord[];
}

export interface RunSnapshot {
  runId?: string;
  status: RunStatus | "unknown";
  /** Last observed status. A running snapshot does not mean a process is still alive. */
  observed: true;
  terminal?: TerminalStatus;
  nodes: NodeRecord[];
  containers: ContainerExecutionRecord[];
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
  private readonly containers = new Map<string, ContainerExecutionRecord>();

  write(event: ExecutionEvent): Promise<void> {
    this.apply(event);
    return Promise.resolve();
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  apply(event: ExecutionEvent): void {
    this.runId ??= event.runId;
    if (event.type === "run-start") {
      this.status = "running";
      for (const entry of event.payload.nodes ?? []) this.seed(entry);
    }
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
    if (event.type === "container-execution-start") {
      this.containers.set(event.payload.containerExecutionId, {
        executionId: event.payload.containerExecutionId,
        definitionPath: event.payload.definitionPath,
        ...(event.payload.parentExecutionId ? { parentExecutionId: event.payload.parentExecutionId } : {}),
        ...(event.payload.parentInstanceId ? { parentInstanceId: event.payload.parentInstanceId } : {}),
        status: "running",
        startedAt: event.timestamp,
        instances: [],
      });
      return;
    }
    if (event.type === "container-instance-start") {
      const execution = this.containers.get(event.payload.containerExecutionId);
      if (!execution) return;
      if (!execution.instances.some((instance) => instance.instanceId === event.payload.containerInstanceId)) {
        execution.instances.push({
          instanceId: event.payload.containerInstanceId,
          executionId: event.payload.containerExecutionId,
          ...(event.payload.parentInstanceId ? { parentInstanceId: event.payload.parentInstanceId } : {}),
          status: "running",
          startedAt: event.timestamp,
        });
      }
      return;
    }
    if (event.type === "container-instance-end") {
      const execution = this.containers.get(event.payload.containerExecutionId);
      const instance = execution?.instances.find((item) => item.instanceId === event.payload.containerInstanceId);
      if (!instance || instance.status !== "running") return;
      instance.status = event.payload.outcome;
      instance.finishedAt = event.timestamp;
      instance.duration = event.payload.duration;
      if (event.payload.message) instance.error = event.payload.message;
      return;
    }
    if (event.type === "container-output-start") {
      const instance = this.instance(event.payload.containerExecutionId, event.payload.containerInstanceId);
      if (!instance) return;
      instance.output = { status: "running" };
      return;
    }
    if (event.type === "container-output-end") {
      const instance = this.instance(event.payload.containerExecutionId, event.payload.containerInstanceId);
      if (!instance) return;
      instance.output = {
        status: event.payload.status === "succeeded" ? "evaluated" : event.payload.status,
        ...(event.payload.status === "succeeded" ? { value: event.payload.value } : {}),
        ...(event.payload.message ? { error: event.payload.message } : {}),
      };
      return;
    }
    if (event.type === "container-return") {
      const instance = this.instance(event.payload.containerExecutionId, event.payload.containerInstanceId);
      if (!instance) return;
      instance.output = {
        status: "committed",
        value: event.payload.value,
      };
      return;
    }
    if (event.type === "container-execution-end") {
      const execution = this.containers.get(event.payload.containerExecutionId);
      if (!execution || execution.status !== "running") return;
      execution.status = event.payload.outcome;
      execution.finishedAt = event.timestamp;
      execution.duration = event.payload.duration;
      if (event.payload.message) execution.error = event.payload.message;
      return;
    }
    const nodeId = event.nodeId;
    if (!nodeId) return;
    const node = this.node(nodeId);
    if (event.type === "cell-start") {
      node.visitCount += 1;
      node.visits.push({
        visitId: event.visitId,
        status: "running",
        startedAt: event.timestamp,
        attempts: [],
      });
      this.refresh(node);
      return;
    }
    const visit = this.visit(node, event.visitId);
    if (event.type === "cell-end") {
      if (!visit) return;
      visit.status = event.payload.status;
      visit.finishedAt = event.timestamp;
      visit.duration = event.payload.duration;
      if (event.payload.message) visit.error = event.payload.message;
      this.refresh(node);
      return;
    }
    if (event.type === "attempt-start") {
      if (!visit || !event.attemptId) return;
      if (!visit.attempts.some((attempt) => attempt.attemptId === event.attemptId)) {
        visit.attempts.push({
          attemptId: event.attemptId,
          attempt: event.payload.attempt,
          status: "running",
          startedAt: event.timestamp,
        });
      }
      this.refresh(node);
      return;
    }
    if (event.type === "attempt-end") {
      const attempt = visit?.attempts.find((item) => item.attemptId === event.attemptId);
      if (!attempt || attempt.status !== "running") return;
      attempt.status = event.payload.status;
      attempt.finishedAt = event.timestamp;
      if (event.payload.message) attempt.error = event.payload.message;
      this.refresh(node);
      return;
    }
    if (event.type === "return") {
      if (!visit) return;
      visit.returnValue = event.payload.value;
      this.refresh(node);
    }
  }

  snapshot(): RunSnapshot {
    return clone({
      runId: this.runId,
      status: this.status,
      observed: true,
      terminal: this.terminal,
      nodes: [...this.nodes.values()],
      containers: [...this.containers.values()],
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

  private seed(entry: NodeCatalogEntry): void {
    const record = this.node(entry.nodeId);
    record.kind ??= entry.kind;
    record.scope ??= entry.scope;
    if (entry.name) record.name ??= entry.name;
    if (entry.cell) record.cell ??= entry.cell;
  }

  private node(nodeId: string): NodeRecord {
    let record = this.nodes.get(nodeId);
    if (!record) {
      record = { nodeId, status: "not-run", visitCount: 0, visits: [] };
      this.nodes.set(nodeId, record);
    }
    return record;
  }

  private instance(executionId: string, instanceId: string): ContainerInstanceRecord | undefined {
    return this.containers.get(executionId)?.instances.find((item) => item.instanceId === instanceId);
  }

  private visit(node: NodeRecord, visitId: string | undefined): VisitRecord | undefined {
    if (!visitId) return undefined;
    return node.visits.find((visit) => visit.visitId === visitId);
  }

  /** Node summary follows the open visit, identified by visit id, not by event arrival order. */
  private refresh(node: NodeRecord): void {
    const current = [...node.visits].reverse().find((visit) => visit.status === "running") ?? node.visits.at(-1);
    if (!current) {
      node.status = "not-run";
      node.currentAttempt = undefined;
      node.latestError = undefined;
      return;
    }
    node.status = current.status;
    node.startedAt = current.startedAt;
    node.finishedAt = current.finishedAt;
    node.duration = current.duration;
    node.latestError = current.error;
    node.latestReturn = current.returnValue;
    const attempt = [...current.attempts].reverse().find((item) => item.status === "running") ?? current.attempts.at(-1);
    node.currentAttempt = attempt?.attempt;
  }
}
