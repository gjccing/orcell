import type { ContextOperation } from "../runtime/executor.js";

export const WORKER_PROTOCOL_VERSION = "3";

export type WorkerState = "created" | "starting" | "ready" | "busy" | "closing" | "closed" | "failed";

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
  invoke(request: WorkerRequest, signal?: AbortSignal): Promise<WorkerResponse>;
  close(): Promise<void>;
}

export interface WorkerOutput {
  stream: "stdout" | "stderr";
  text: string;
  requestId?: string;
  identity?: InvocationIdentity;
}
