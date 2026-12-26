import type { ContextOperation } from "../runtime/executor.js";

export const WORKER_PROTOCOL_VERSION = "4";

/** Conservative default: sequential workflows reuse one worker. */
export const DEFAULT_MAX_WORKERS = 1;

/** Bounded waiters for a worker slot. */
export const DEFAULT_MAX_QUEUE = 64;

/** Consecutive start failures before the manager stops replacing a worker. */
export const MAX_WORKER_START_FAILURES = 8;

/** Recycle an idle worker after this many invocations so supervisor resources cannot accumulate without bound. */
export const DEFAULT_MAX_WORKER_INVOCATIONS = 512;

export type WorkerState = "created" | "starting" | "ready" | "busy" | "closing" | "closed" | "failed";

/** Manager-facing lifecycle. Adapter `ready` maps to idle, `closing` to stopping, `closed` to terminated. */
export type WorkerLifecycleState =
  | "created"
  | "starting"
  | "idle"
  | "busy"
  | "stopping"
  | "terminated"
  | "failed";

export type InvocationKind = "code" | "expression";

export interface ArtifactReference {
  id: string;
  kind: InvocationKind;
  path: string;
}

export interface ContextSnapshot {
  scopes: string[];
  states: Record<string, unknown>[];
  returns: Record<string, unknown[]>;
  args: string[];
  inputs: Record<string, unknown>;
  trigger?: {
    id: string;
    type: string;
    timestamp: string;
    payload: unknown;
    metadata?: Record<string, unknown>;
  };
}

export interface InvocationIdentity {
  kind: InvocationKind;
  name: string;
  scopes: string[];
  attempt?: number;
  nodeId?: string;
  visitId?: string;
  attemptId?: string;
  occurrence?: number;
  runId?: string;
  containerExecutionId?: string;
  instanceId?: string;
  branchId?: string;
  invocationId?: string;
  workerId?: string;
}

export interface WorkerRequest {
  requestId: string;
  protocolVersion: string;
  artifact: ArtifactReference;
  kind: InvocationKind;
  snapshot: ContextSnapshot;
  identity: InvocationIdentity;
  timeoutMs: number;
}

export interface WorkerError {
  message: string;
  name?: string;
}

export interface WorkerResponse {
  requestId: string;
  ok: boolean;
  result?: unknown;
  changes?: Record<string, unknown>;
  operations?: ContextOperation[];
  error?: WorkerError;
}

/** Language- and transport-neutral worker. It executes artifacts and does not own workflow control flow. */
export interface Worker {
  readonly state: WorkerState;
  readonly pid: number | undefined;
  start(): Promise<void>;
  invoke(
    request: WorkerRequest,
    signal?: AbortSignal,
    onCandidate?: (ok: boolean) => void,
  ): Promise<WorkerResponse>;
  close(): Promise<void>;
  inspectExecution?(): ExecutionEnvironmentInspection;
}

export interface WorkerManagerOptions {
  maxWorkers?: number;
  maxQueue?: number;
  maxInvocations?: number;
  environmentIdentity?: string;
  protocolVersion?: string;
}

export interface WorkerLease {
  readonly workerId: string;
  readonly assignmentId: string;
  release(): Promise<void>;
}

export interface WorkerPoolInspection {
  maxWorkers: number;
  maxQueue: number;
  workerCount: number;
  idleCount: number;
  busyCount: number;
  queuedCount: number;
  createdCount: number;
  reuseCount: number;
  recycleCount: number;
  lastRecycleReason?: string;
  peakWorkers: number;
  queueHighWater: number;
  closed: boolean;
  executionEnvironmentsCreated: number;
  activeExecutionEnvironments: number;
  drainingExecutionEnvironments: number;
  peakExecutionEnvironments: number;
  workers: Array<{
    workerId: string;
    lifecycle: WorkerLifecycleState;
    pid?: number;
    assignmentId?: string;
    requestId?: string;
    environmentIdentity?: string;
    protocolVersion: string;
    executionEnvironmentsCreated?: number;
    activeExecutionEnvironments?: number;
    drainingExecutionEnvironments?: number;
    peakExecutionEnvironments?: number;
  }>;
}

export interface ExecutionEnvironmentInspection {
  created: number;
  active: number;
  draining: number;
  peak: number;
}

export interface WorkerOutput {
  stream: "stdout" | "stderr";
  text: string;
  requestId?: string;
  identity?: InvocationIdentity;
}
