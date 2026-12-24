export const EVENT_SCHEMA_VERSION = "1";

export type RunStatus = "running" | "succeeded" | "failed" | "cancelled";
export type NodeStatus = "not-run" | "running" | "succeeded" | "failed" | "cancelled";
export type TerminalStatus = "succeeded" | "failed" | "cancelled";

export interface EventIdentity {
  programIdentity?: string;
  nodeId?: string;
  visitId?: string;
  attemptId?: string;
  workerId?: string;
  requestId?: string;
  artifactId?: string;
}

interface Envelope<Type extends string, Payload> extends EventIdentity {
  schemaVersion: typeof EVENT_SCHEMA_VERSION;
  runId: string;
  type: Type;
  sequence: number;
  timestamp: string;
  payload: Payload;
}

export interface RunEnvironmentInfo {
  lang: string;
  version: string | null;
  runtime: string;
  hash: string;
}

/** Executable node listed by a generated program. It is not used to choose control flow. */
export interface NodeCatalogEntry {
  nodeId: string;
  kind: string;
  scope: string;
  name?: string;
  cell?: string;
}

export type ExecutionEvent =
  | Envelope<"run-start", {
    workflow: string;
    cells: number;
    environment: RunEnvironmentInfo;
    programIdentity?: string;
    runtimeAbi?: string;
    nodes?: NodeCatalogEntry[];
  }>
  | Envelope<"run-end", { status: "succeeded"; result?: unknown }>
  | Envelope<"run-error", { status: "failed"; message: string }>
  | Envelope<"run-cancelled", { status: "cancelled"; message: string }>
  | Envelope<"cell-start", { kind: string; scope: string; name?: string; cell?: string }>
  | Envelope<"cell-end", { kind: string; scope: string; name?: string; cell?: string; status: TerminalStatus; duration: number; message?: string }>
  | Envelope<"attempt-start", { cell?: string; attempt: number }>
  | Envelope<"attempt-end", { cell?: string; attempt: number; status: TerminalStatus; message?: string }>
  | Envelope<"retry", { cell: string; attempt: number; message: string }>
  | Envelope<"worker-start", { state: string }>
  | Envelope<"worker-ready", { pid?: number; state: string }>
  | Envelope<"worker-error", { message: string; pid?: number }>
  | Envelope<"worker-close", { pid?: number }>
  | Envelope<"worker-closed", { pid?: number }>
  | Envelope<"worker-acquired", { assignmentId: string; invocationId?: string }>
  | Envelope<"worker-assigned", { assignmentId: string; requestId: string; invocationId?: string; attemptId?: string }>
  | Envelope<"worker-invocation-completed", { assignmentId: string; requestId: string; ok: boolean }>
  | Envelope<"worker-invocation-cancelled", { assignmentId?: string; requestId?: string; message: string }>
  | Envelope<"worker-released", { assignmentId: string }>
  | Envelope<"worker-crashed", { message: string; pid?: number }>
  | Envelope<"worker-terminated", { pid?: number }>
  | Envelope<"worker-pool-shutdown", { force: boolean; workers: number }>
  | Envelope<"stdout", { text: string; cell?: string; scope?: string }>
  | Envelope<"stderr", { text: string; cell?: string; scope?: string }>
  | Envelope<"context", { cell: string; method: string; key: string; value?: unknown }>
  | Envelope<"state-committed", { cell: string; scope: string; changes: Record<string, unknown> }>
  | Envelope<"return", { cell: string; scope: string; value?: unknown }>
  | Envelope<"input", { scope: string; name: string; value?: unknown }>
  | Envelope<"goto", { scope: string; target: string; jump: boolean; value?: unknown }>
  | Envelope<"exit", { scope: string; stop: string; leave: boolean; value?: unknown }>
  | Envelope<"usage", {
    cell: string;
    model: string;
    attempt: number;
    occurrence?: number;
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    cachedInputTokens?: number;
    reasoningTokens?: number;
  }>
  | Envelope<"environment", { cell: string; hash: string; path: string }>
  | Envelope<"container-execution-start", {
    definitionPath: string;
    containerExecutionId: string;
    parentExecutionId?: string;
    parentInstanceId?: string;
  }>
  | Envelope<"container-execution-end", {
    definitionPath: string;
    containerExecutionId: string;
    parentExecutionId?: string;
    parentInstanceId?: string;
    outcome: "succeeded" | "failed" | "cancelled" | "timed-out";
    duration: number;
    message?: string;
  }>
  | Envelope<"container-instance-start", {
    definitionPath: string;
    containerExecutionId: string;
    containerInstanceId: string;
    parentExecutionId?: string;
    parentInstanceId?: string;
  }>
  | Envelope<"container-instance-end", {
    definitionPath: string;
    containerExecutionId: string;
    containerInstanceId: string;
    parentExecutionId?: string;
    parentInstanceId?: string;
    outcome: "succeeded" | "failed" | "cancelled" | "timed-out";
    duration: number;
    message?: string;
  }>
  | Envelope<"container-output-start", {
    definitionPath: string;
    containerExecutionId: string;
    containerInstanceId: string;
    parentExecutionId?: string;
    parentInstanceId?: string;
  }>
  | Envelope<"container-output-end", {
    definitionPath: string;
    containerExecutionId: string;
    containerInstanceId: string;
    parentExecutionId?: string;
    parentInstanceId?: string;
    status: TerminalStatus;
    duration: number;
    value?: unknown;
    message?: string;
  }>
  | Envelope<"container-return", {
    definitionPath: string;
    containerExecutionId: string;
    containerInstanceId: string;
    parentExecutionId?: string;
    parentInstanceId?: string;
    value?: unknown;
  }>
  | Envelope<"trigger-initialized", {
    definitionPath: string;
    trigger: string;
    containerExecutionId?: string;
    runId?: string;
  }>
  | Envelope<"trigger-waiting", {
    definitionPath: string;
    trigger: string;
    containerExecutionId?: string;
    runId?: string;
  }>
  | Envelope<"trigger-event", {
    definitionPath: string;
    trigger: string;
    eventId: string;
    timestamp: string;
    containerExecutionId?: string;
    runId?: string;
    instanceIndex?: number;
    runsUsed?: number;
  }>
  | Envelope<"trigger-end", {
    definitionPath: string;
    trigger: string;
    containerExecutionId?: string;
    runId?: string;
  }>
  | Envelope<"container-activation-start", {
    definitionPath: string;
    trigger: string;
    runs: number | "unlimited";
    lifetime?: number;
    timeout?: number;
    containerExecutionId?: string;
    runId?: string;
  }>
  | Envelope<"container-activation-end", {
    definitionPath: string;
    runsUsed: number;
    state: string;
    reason?: string;
    outcome?: "succeeded" | "failed" | "cancelled" | "timed-out";
    containerExecutionId?: string;
    runId?: string;
  }>
  | Envelope<"container-runs-exhausted", {
    definitionPath: string;
    runsUsed: number;
    containerExecutionId?: string;
    runId?: string;
  }>
  | Envelope<"container-lifetime-expired", {
    definitionPath: string;
    containerExecutionId?: string;
    runId?: string;
  }>
  | Envelope<"container-draining", {
    definitionPath: string;
    reason: string;
    containerExecutionId?: string;
    runId?: string;
  }>
  | Envelope<"branch-start", {
    definitionPath: string;
    branchId: string;
    branchKey: string;
    containerExecutionId?: string;
    containerInstanceId?: string;
  }>
  | Envelope<"branch-end", {
    definitionPath: string;
    branchId: string;
    branchKey: string;
    outcome: "succeeded" | "failed" | "cancelled" | "timed-out";
    message?: string;
    containerExecutionId?: string;
    containerInstanceId?: string;
  }>;

export type EventType = ExecutionEvent["type"];
export type EventPayload<T extends EventType> = Extract<ExecutionEvent, { type: T }>["payload"];

export interface EventListener {
  (event: ExecutionEvent): void | Promise<void>;
}

export interface EventSink {
  write(event: ExecutionEvent): Promise<void>;
  flush(): Promise<void>;
  close?(): Promise<void>;
}
