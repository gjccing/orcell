import type { EventSink, ExecutionEvent, NodeCatalogEntry, NodeStatus, RunStatus, TerminalStatus } from "./types.js";

export const DEFAULT_LIVE_HISTORY_LIMIT = 64;

export type HistoryMode = "bounded" | "full";

export interface ProjectorOptions {
  history?: HistoryMode | { mode?: HistoryMode; limit?: number };
}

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

export interface OutcomeCounters {
  started: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  timedOut: number;
}

export interface VisitCounters {
  started: number;
  succeeded: number;
  failed: number;
  cancelled: number;
}

export interface SnapshotHistory {
  mode: HistoryMode;
  truncated: boolean;
  limit?: number;
  retained: {
    executions: number;
    instances: number;
    visits: number;
    attempts: number;
  };
  executions: OutcomeCounters;
  instances: OutcomeCounters;
  visits: VisitCounters;
  lastSuccessfulOutput?: {
    definitionPath: string;
    containerExecutionId: string;
    containerInstanceId: string;
    value: unknown;
  };
}

export interface RunSnapshot {
  runId?: string;
  status: RunStatus | "unknown";
  /** Last observed status. A running snapshot does not mean a process is still alive. */
  observed: true;
  terminal?: TerminalStatus;
  nodes: NodeRecord[];
  containers: ContainerExecutionRecord[];
  history: SnapshotHistory;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function emptyOutcomes(): OutcomeCounters {
  return { started: 0, succeeded: 0, failed: 0, cancelled: 0, timedOut: 0 };
}

function emptyVisits(): VisitCounters {
  return { started: 0, succeeded: 0, failed: 0, cancelled: 0 };
}

function resolveHistory(options?: ProjectorOptions): { mode: HistoryMode; limit: number } {
  const history = options?.history;
  if (history === "full") return { mode: "full", limit: Number.POSITIVE_INFINITY };
  if (typeof history === "object" && history.mode === "full") return { mode: "full", limit: Number.POSITIVE_INFINITY };
  const limit = typeof history === "object" && history.limit !== undefined ? history.limit : DEFAULT_LIVE_HISTORY_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Projector history limit must be a positive integer");
  return { mode: "bounded", limit };
}

function countOutcome(counters: OutcomeCounters, status: "succeeded" | "failed" | "cancelled" | "timed-out"): void {
  if (status === "succeeded") counters.succeeded += 1;
  else if (status === "failed") counters.failed += 1;
  else if (status === "cancelled") counters.cancelled += 1;
  else counters.timedOut += 1;
}

/** Derives run status from events. It does not execute a workflow or change context. */
export class RunStateProjector implements EventSink {
  private runId: string | undefined;
  private status: RunStatus | "unknown" = "unknown";
  private terminal: TerminalStatus | undefined;
  private truncated = false;
  private readonly historyMode: HistoryMode;
  private readonly historyLimit: number;
  private readonly nodes = new Map<string, NodeRecord>();
  private readonly containers = new Map<string, ContainerExecutionRecord>();
  private readonly instances = new Map<string, ContainerInstanceRecord>();
  private readonly visits = new Map<string, { nodeId: string; visit: VisitRecord }>();
  private readonly attempts = new Map<string, { visitId: string; attempt: AttemptRecord }>();
  private readonly runningVisit = new Map<string, Set<string>>();
  private readonly latestVisit = new Map<string, string>();
  private readonly runningAttempt = new Map<string, string>();
  private readonly completedExecutions: string[] = [];
  private readonly completedInstances = new Map<string, string[]>();
  private readonly completedVisits = new Map<string, string[]>();
  private readonly completedAttempts = new Map<string, string[]>();
  private readonly executionCounts = emptyOutcomes();
  private readonly instanceCounts = emptyOutcomes();
  private readonly visitCounts = emptyVisits();
  private lastSuccessfulOutput: SnapshotHistory["lastSuccessfulOutput"];

  constructor(options?: ProjectorOptions) {
    const resolved = resolveHistory(options);
    this.historyMode = resolved.mode;
    this.historyLimit = resolved.limit;
  }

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
      const record: ContainerExecutionRecord = {
        executionId: event.payload.containerExecutionId,
        definitionPath: event.payload.definitionPath,
        ...(event.payload.parentExecutionId ? { parentExecutionId: event.payload.parentExecutionId } : {}),
        ...(event.payload.parentInstanceId ? { parentInstanceId: event.payload.parentInstanceId } : {}),
        status: "running",
        startedAt: event.timestamp,
        instances: [],
      };
      this.containers.set(record.executionId, record);
      this.completedInstances.set(record.executionId, []);
      this.executionCounts.started += 1;
      return;
    }
    if (event.type === "container-instance-start") {
      const execution = this.containers.get(event.payload.containerExecutionId);
      if (!execution) return;
      if (!this.instances.has(event.payload.containerInstanceId)) {
        const record: ContainerInstanceRecord = {
          instanceId: event.payload.containerInstanceId,
          executionId: event.payload.containerExecutionId,
          ...(event.payload.parentInstanceId ? { parentInstanceId: event.payload.parentInstanceId } : {}),
          status: "running",
          startedAt: event.timestamp,
        };
        this.instances.set(record.instanceId, record);
        execution.instances.push(record);
        this.instanceCounts.started += 1;
      }
      return;
    }
    if (event.type === "container-instance-end") {
      const instance = this.instances.get(event.payload.containerInstanceId);
      if (!instance || instance.status !== "running") return;
      instance.status = event.payload.outcome;
      instance.finishedAt = event.timestamp;
      instance.duration = event.payload.duration;
      if (event.payload.message) instance.error = event.payload.message;
      countOutcome(this.instanceCounts, event.payload.outcome);
      const completed = this.completedInstances.get(instance.executionId) ?? [];
      completed.push(instance.instanceId);
      this.completedInstances.set(instance.executionId, completed);
      this.pruneInstances(instance.executionId);
      return;
    }
    if (event.type === "container-output-start") {
      const instance = this.instances.get(event.payload.containerInstanceId);
      if (!instance) return;
      instance.output = { status: "running" };
      return;
    }
    if (event.type === "container-output-end") {
      const instance = this.instances.get(event.payload.containerInstanceId);
      if (!instance) return;
      instance.output = {
        status: event.payload.status === "succeeded" ? "evaluated" : event.payload.status,
        ...(event.payload.status === "succeeded" ? { value: event.payload.value } : {}),
        ...(event.payload.message ? { error: event.payload.message } : {}),
      };
      return;
    }
    if (event.type === "container-return") {
      const instance = this.instances.get(event.payload.containerInstanceId);
      if (instance) {
        instance.output = {
          status: "committed",
          value: event.payload.value,
        };
      }
      this.lastSuccessfulOutput = {
        definitionPath: event.payload.definitionPath,
        containerExecutionId: event.payload.containerExecutionId,
        containerInstanceId: event.payload.containerInstanceId,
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
      countOutcome(this.executionCounts, event.payload.outcome);
      this.completedExecutions.push(execution.executionId);
      this.pruneExecutions();
      return;
    }
    const nodeId = event.nodeId;
    if (!nodeId) return;
    const node = this.node(nodeId);
    if (event.type === "cell-start") {
      node.visitCount += 1;
      const visit: VisitRecord = {
        visitId: event.visitId,
        status: "running",
        startedAt: event.timestamp,
        attempts: [],
      };
      node.visits.push(visit);
      if (event.visitId) {
        this.visits.set(event.visitId, { nodeId, visit });
        const running = this.runningVisit.get(nodeId) ?? new Set<string>();
        running.add(event.visitId);
        this.runningVisit.set(nodeId, running);
        this.latestVisit.set(nodeId, event.visitId);
        this.completedAttempts.set(event.visitId, []);
      }
      this.visitCounts.started += 1;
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
      if (event.payload.status === "succeeded") this.visitCounts.succeeded += 1;
      else if (event.payload.status === "failed") this.visitCounts.failed += 1;
      else if (event.payload.status === "cancelled") this.visitCounts.cancelled += 1;
      if (event.visitId) {
        const running = this.runningVisit.get(nodeId);
        running?.delete(event.visitId);
        if (running && running.size === 0) this.runningVisit.delete(nodeId);
        if (!this.runningVisit.has(nodeId)) this.latestVisit.set(nodeId, event.visitId);
        const completed = this.completedVisits.get(nodeId) ?? [];
        if (!completed.includes(event.visitId)) completed.push(event.visitId);
        this.completedVisits.set(nodeId, completed);
        this.pruneVisits(node);
      }
      this.refresh(node);
      return;
    }
    if (event.type === "attempt-start") {
      if (!visit || !event.attemptId) return;
      if (!this.attempts.has(event.attemptId)) {
        const attempt: AttemptRecord = {
          attemptId: event.attemptId,
          attempt: event.payload.attempt,
          status: "running",
          startedAt: event.timestamp,
        };
        visit.attempts.push(attempt);
        this.attempts.set(event.attemptId, { visitId: event.visitId!, attempt });
        this.runningAttempt.set(event.visitId!, event.attemptId);
      }
      this.refresh(node);
      return;
    }
    if (event.type === "attempt-end") {
      const indexed = event.attemptId ? this.attempts.get(event.attemptId) : undefined;
      const attempt = indexed?.attempt;
      if (!attempt || attempt.status !== "running") return;
      attempt.status = event.payload.status;
      attempt.finishedAt = event.timestamp;
      if (event.payload.message) attempt.error = event.payload.message;
      if (event.visitId) {
        this.runningAttempt.delete(event.visitId);
        const completed = this.completedAttempts.get(event.visitId) ?? [];
        completed.push(event.attemptId!);
        this.completedAttempts.set(event.visitId, completed);
        if (visit) this.pruneAttempts(visit);
      }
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
      history: this.historySnapshot(),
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

  retainedCounts(): SnapshotHistory["retained"] {
    return this.historySnapshot().retained;
  }

  private historySnapshot(): SnapshotHistory {
    let visits = 0;
    let attempts = 0;
    for (const node of this.nodes.values()) {
      visits += node.visits.length;
      for (const visit of node.visits) attempts += visit.attempts.length;
    }
    return {
      mode: this.historyMode,
      truncated: this.truncated,
      ...(this.historyMode === "bounded" ? { limit: this.historyLimit } : {}),
      retained: {
        executions: this.containers.size,
        instances: this.instances.size,
        visits,
        attempts,
      },
      executions: { ...this.executionCounts },
      instances: { ...this.instanceCounts },
      visits: { ...this.visitCounts },
      ...(this.lastSuccessfulOutput ? { lastSuccessfulOutput: this.lastSuccessfulOutput } : {}),
    };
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
      this.completedVisits.set(nodeId, []);
    }
    return record;
  }

  private visit(_node: NodeRecord, visitId: string | undefined): VisitRecord | undefined {
    if (!visitId) return undefined;
    return this.visits.get(visitId)?.visit;
  }

  private pruneInstances(executionId: string): void {
    if (this.historyMode === "full") return;
    const completed = this.completedInstances.get(executionId);
    const execution = this.containers.get(executionId);
    if (!completed || !execution) return;
    while (completed.length > this.historyLimit) {
      const instanceId = completed.shift();
      if (!instanceId) break;
      const instance = this.instances.get(instanceId);
      if (!instance || instance.status === "running") continue;
      this.instances.delete(instanceId);
      const index = execution.instances.indexOf(instance);
      if (index >= 0) execution.instances.splice(index, 1);
      this.truncated = true;
    }
  }

  private pruneExecutions(): void {
    if (this.historyMode === "full") return;
    const activeParents = new Set<string>();
    for (const execution of this.containers.values()) {
      if (execution.status === "running" && execution.parentExecutionId) activeParents.add(execution.parentExecutionId);
    }
    let index = 0;
    while (this.completedExecutions.length > this.historyLimit && index < this.completedExecutions.length) {
      const executionId = this.completedExecutions[index];
      if (!executionId || activeParents.has(executionId)) {
        index += 1;
        continue;
      }
      this.completedExecutions.splice(index, 1);
      const execution = this.containers.get(executionId);
      if (!execution || execution.status === "running") continue;
      for (const instance of execution.instances) this.instances.delete(instance.instanceId);
      this.completedInstances.delete(executionId);
      this.containers.delete(executionId);
      this.truncated = true;
    }
  }

  private pruneVisits(node: NodeRecord): void {
    if (this.historyMode === "full") return;
    const completed = this.completedVisits.get(node.nodeId);
    if (!completed) return;
    while (completed.length > this.historyLimit) {
      const visitId = completed.shift();
      if (!visitId) break;
      const indexed = this.visits.get(visitId);
      if (!indexed || indexed.visit.status === "running") continue;
      for (const attempt of indexed.visit.attempts) {
        if (attempt.attemptId) this.attempts.delete(attempt.attemptId);
      }
      this.completedAttempts.delete(visitId);
      this.runningAttempt.delete(visitId);
      this.visits.delete(visitId);
      const index = node.visits.indexOf(indexed.visit);
      if (index >= 0) node.visits.splice(index, 1);
      this.truncated = true;
    }
  }

  private pruneAttempts(visit: VisitRecord): void {
    if (this.historyMode === "full" || !visit.visitId) return;
    const completed = this.completedAttempts.get(visit.visitId);
    if (!completed) return;
    while (completed.length > this.historyLimit) {
      const attemptId = completed.shift();
      if (!attemptId) break;
      const indexed = this.attempts.get(attemptId);
      if (!indexed || indexed.attempt.status === "running") continue;
      this.attempts.delete(attemptId);
      const index = visit.attempts.indexOf(indexed.attempt);
      if (index >= 0) visit.attempts.splice(index, 1);
      this.truncated = true;
    }
  }

  /** Node summary follows the open visit, identified by visit id, not by event arrival order. */
  private refresh(node: NodeRecord): void {
    const running = this.runningVisit.get(node.nodeId);
    const currentId = (running && running.size > 0 ? [...running].at(-1) : undefined) ?? this.latestVisit.get(node.nodeId);
    const current = currentId ? this.visits.get(currentId)?.visit : node.visits.at(-1);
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
    const attemptId = current.visitId ? this.runningAttempt.get(current.visitId) : undefined;
    const attempt = (attemptId ? this.attempts.get(attemptId)?.attempt : undefined) ?? current.attempts.at(-1);
    node.currentAttempt = attempt?.attempt;
  }
}
