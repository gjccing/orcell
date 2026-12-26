import { randomUUID } from "node:crypto";
import { newAssignmentId, newInvocationId, newWorkerId } from "../events/identity.js";
import type { EventPublisher } from "../events/publisher.js";
import { CancelledError, ExecutorError, abortError, requireTimeoutMs, throwIfAborted } from "../runtime/errors.js";
import { cloneContextSnapshot } from "./snapshot.js";
import type {
  Worker,
  WorkerLease,
  WorkerLifecycleState,
  WorkerManagerOptions,
  WorkerPoolInspection,
  WorkerRequest,
  WorkerResponse,
  WorkerState,
} from "./types.js";
import {
  DEFAULT_MAX_QUEUE,
  DEFAULT_MAX_WORKERS,
  DEFAULT_MAX_WORKER_INVOCATIONS,
  MAX_WORKER_START_FAILURES,
  WORKER_PROTOCOL_VERSION,
} from "./types.js";

export const DEFAULT_INVOCATION_TIMEOUT_MS = 120_000;

interface PooledWorker {
  worker: Worker;
  workerId: string;
  lifecycle: WorkerLifecycleState;
  environmentIdentity?: string;
  protocolVersion: string;
  assignmentId?: string;
  requestId?: string;
  reused: boolean;
  invocations: number;
}

interface Waiter {
  resolve: (lease: WorkerLease) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  abort?: () => void;
}

interface PendingInvocation {
  requestId: string;
  assignmentId: string;
  workerId: string;
  settled: boolean;
}

function requireCapacity(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function lifecycleOf(state: WorkerState): WorkerLifecycleState {
  if (state === "ready") return "idle";
  if (state === "busy") return "busy";
  if (state === "closing") return "stopping";
  if (state === "closed") return "terminated";
  if (state === "failed") return "failed";
  if (state === "starting") return "starting";
  return "created";
}

/** Run-scoped worker pool. One active attempt per worker. It never retries a cell. */
export class WorkerManager {
  private readonly workers = new Map<string, PooledWorker>();
  private readonly idle: string[] = [];
  private readonly waiters: Waiter[] = [];
  private readonly pending = new Map<string, PendingInvocation>();
  private readonly completed = new Set<string>();
  private readonly leases = new Map<string, { workerId: string; released: boolean }>();
  private closed = false;
  private closing: Promise<void> | undefined;
  private starting = 0;
  private reserved = 0;
  private startFailures = 0;
  private createdCount = 0;
  private reuseCount = 0;
  private recycleCount = 0;
  private lastRecycleReason: string | undefined;
  private peakWorkers = 0;
  private queueHighWater = 0;
  private lastWorkerId: string | undefined;
  readonly maxWorkers: number;
  readonly maxQueue: number;
  readonly maxInvocations: number;
  readonly environmentIdentity?: string;
  readonly protocolVersion: string;

  constructor(
    private readonly createWorker: () => Worker,
    private readonly events?: EventPublisher,
    options: WorkerManagerOptions = {},
  ) {
    this.maxWorkers = requireCapacity(options.maxWorkers ?? DEFAULT_MAX_WORKERS, "maxWorkers");
    this.maxQueue = requireCapacity(options.maxQueue ?? DEFAULT_MAX_QUEUE, "maxQueue");
    this.maxInvocations = requireCapacity(options.maxInvocations ?? DEFAULT_MAX_WORKER_INVOCATIONS, "maxInvocations");
    this.environmentIdentity = options.environmentIdentity;
    this.protocolVersion = options.protocolVersion ?? WORKER_PROTOCOL_VERSION;
  }

  get state(): WorkerState {
    if (this.closed) return "closed";
    if ([...this.workers.values()].some((item) => item.worker.state === "busy")) return "busy";
    if (this.workers.size === 0) return "created";
    return "ready";
  }

  get pid(): number | undefined {
    if (this.workers.size !== 1) return undefined;
    return [...this.workers.values()][0]?.worker.pid;
  }

  get workerId(): string | undefined {
    return this.lastWorkerId;
  }

  inspect(): WorkerPoolInspection {
    const workers = [...this.workers.values()];
    return {
      maxWorkers: this.maxWorkers,
      maxQueue: this.maxQueue,
      workerCount: workers.length,
      idleCount: workers.filter((item) => item.lifecycle === "idle").length,
      busyCount: workers.filter((item) => item.lifecycle === "busy").length,
      queuedCount: this.waiters.length,
      createdCount: this.createdCount,
      reuseCount: this.reuseCount,
      recycleCount: this.recycleCount,
      ...(this.lastRecycleReason ? { lastRecycleReason: this.lastRecycleReason } : {}),
      peakWorkers: this.peakWorkers,
      queueHighWater: this.queueHighWater,
      closed: this.closed,
      executionEnvironmentsCreated: workers.reduce((sum, item) => sum + (item.worker.inspectExecution?.().created ?? 0), 0),
      activeExecutionEnvironments: workers.reduce((sum, item) => sum + (item.worker.inspectExecution?.().active ?? 0), 0),
      drainingExecutionEnvironments: workers.reduce((sum, item) => sum + (item.worker.inspectExecution?.().draining ?? 0), 0),
      peakExecutionEnvironments: workers.reduce((sum, item) => Math.max(sum, item.worker.inspectExecution?.().peak ?? 0), 0),
      workers: workers.map((item) => {
        const execution = item.worker.inspectExecution?.();
        return {
          workerId: item.workerId,
          lifecycle: item.lifecycle,
          pid: item.worker.pid,
          assignmentId: item.assignmentId,
          requestId: item.requestId,
          environmentIdentity: item.environmentIdentity,
          protocolVersion: item.protocolVersion,
          ...(execution ? {
            executionEnvironmentsCreated: execution.created,
            activeExecutionEnvironments: execution.active,
            drainingExecutionEnvironments: execution.draining,
            peakExecutionEnvironments: execution.peak,
          } : {}),
        };
      }),
    };
  }

  async invoke(
    request: Omit<WorkerRequest, "requestId" | "protocolVersion">,
    signal?: AbortSignal,
    onCandidate?: (ok: boolean) => void,
  ): Promise<WorkerResponse> {
    const lease = await this.acquire(signal);
    try {
      return await this.submit(lease, request, signal, onCandidate);
    } finally {
      await lease.release();
    }
  }

  async acquire(signal?: AbortSignal, environmentIdentity?: string): Promise<WorkerLease> {
    if (this.closed) throw new Error("Worker manager is closed");
    throwIfAborted(signal);
    this.assertEnvironment(environmentIdentity);
    const idle = this.takeIdle();
    if (idle) return this.lease(idle);
    if (this.reserved < this.maxWorkers) {
      this.reserved += 1;
      this.starting += 1;
      try {
        const created = await this.startWorker();
        return this.lease(created);
      } catch (error) {
        if (this.reserved > this.workers.size) this.reserved -= 1;
        throw error;
      } finally {
        this.starting -= 1;
      }
    }
    if (this.waiters.length >= this.maxQueue) {
      throw new Error("Worker acquisition queue is full");
    }
    return new Promise<WorkerLease>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      const abort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(abortError(signal));
      };
      waiter.abort = abort;
      if (signal) {
        if (signal.aborted) {
          reject(abortError(signal));
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
      }
      this.waiters.push(waiter);
      this.queueHighWater = Math.max(this.queueHighWater, this.waiters.length);
    });
  }

  async submit(
    lease: WorkerLease,
    request: Omit<WorkerRequest, "requestId" | "protocolVersion">,
    signal?: AbortSignal,
    onCandidate?: (ok: boolean) => void,
  ): Promise<WorkerResponse> {
    if (this.closed) throw new Error("Worker manager is closed");
    throwIfAborted(signal);
    requireTimeoutMs(request.timeoutMs, "Worker timeout");
    const owned = this.leases.get(lease.assignmentId);
    if (!owned || owned.released || owned.workerId !== lease.workerId) {
      throw new Error("Worker lease is not active");
    }
    const live = this.workers.get(lease.workerId);
    if (!live) throw new Error("Worker assignment is no longer available");
    if (live.lifecycle === "busy") throw new Error("Worker is already handling an invocation");
    const invocationId = request.identity.invocationId ?? newInvocationId();
    const payload: WorkerRequest = {
      ...request,
      snapshot: cloneContextSnapshot(request.snapshot),
      identity: {
        ...request.identity,
        invocationId,
        workerId: live.workerId,
      },
      requestId: randomUUID(),
      protocolVersion: this.protocolVersion,
    };
    const pending: PendingInvocation = {
      requestId: payload.requestId,
      assignmentId: lease.assignmentId,
      workerId: live.workerId,
      settled: false,
    };
    this.pending.set(payload.requestId, pending);
    live.lifecycle = "busy";
    live.assignmentId = lease.assignmentId;
    live.requestId = payload.requestId;
    this.lastWorkerId = live.workerId;
    await this.events?.publish({
      type: "worker-assigned",
      workerId: live.workerId,
      requestId: payload.requestId,
      attemptId: payload.identity.attemptId,
      payload: {
        assignmentId: lease.assignmentId,
        requestId: payload.requestId,
        invocationId,
        ...(payload.identity.attemptId ? { attemptId: payload.identity.attemptId } : {}),
      },
    });
    try {
      const response = await live.worker.invoke(payload, signal, onCandidate);
      if (pending.settled) throw new Error("Worker response was already settled");
      pending.settled = true;
      this.pending.delete(payload.requestId);
      if (this.completed.has(payload.requestId)) {
        throw new Error("Duplicate worker response");
      }
      this.completed.add(payload.requestId);
      if (response.requestId !== payload.requestId) {
        await this.retire(live, "Worker response did not match the request id", true);
        throw new Error("Worker response did not match the request id");
      }
      if (live.assignmentId !== lease.assignmentId) {
        throw new Error("Late worker response does not match the current assignment");
      }
      live.invocations += 1;
      await this.events?.publish({
        type: "worker-invocation-completed",
        workerId: live.workerId,
        requestId: payload.requestId,
        payload: { assignmentId: lease.assignmentId, requestId: payload.requestId, ok: response.ok },
      });
      return response;
    } catch (error) {
      pending.settled = true;
      this.pending.delete(payload.requestId);
      if (signal?.aborted) {
        const failure = abortError(signal);
        await this.events?.publish({
          type: "worker-invocation-cancelled",
          workerId: live.workerId,
          requestId: payload.requestId,
          payload: { assignmentId: lease.assignmentId, requestId: payload.requestId, message: failure.message },
        });
        await this.retire(live, failure.message, true);
        throw failure;
      }
      if (live.worker.state !== "ready") {
        await this.retire(live, error instanceof Error ? error.message : String(error), true);
      } else {
        live.lifecycle = "idle";
        live.assignmentId = undefined;
        live.requestId = undefined;
      }
      throw error;
    } finally {
      if (this.completed.size > this.maxQueue * 4) {
        const oldest = this.completed.values().next().value;
        if (oldest) this.completed.delete(oldest);
      }
    }
  }

  async close(options: { force?: boolean } = {}): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = this.closePool(Boolean(options.force));
    return this.closing;
  }

  private assertEnvironment(environmentIdentity?: string): void {
    if (!environmentIdentity || !this.environmentIdentity) return;
    if (environmentIdentity !== this.environmentIdentity) {
      throw new Error(`Worker environment '${environmentIdentity}' is incompatible with '${this.environmentIdentity}'`);
    }
  }

  private takeIdle(): PooledWorker | undefined {
    while (this.idle.length > 0) {
      const workerId = this.idle.shift();
      if (!workerId) continue;
      const live = this.workers.get(workerId);
      if (live && live.lifecycle === "idle" && live.worker.state === "ready") return live;
    }
    return undefined;
  }

  private lease(live: PooledWorker): WorkerLease {
    if (live.reused) this.reuseCount += 1;
    live.reused = true;
    live.lifecycle = "idle";
    const assignmentId = newAssignmentId();
    this.leases.set(assignmentId, { workerId: live.workerId, released: false });
    live.assignmentId = assignmentId;
    void this.events?.publish({
      type: "worker-acquired",
      workerId: live.workerId,
      payload: { assignmentId },
    });
    return {
      workerId: live.workerId,
      assignmentId,
      release: async () => {
        await this.release(assignmentId);
      },
    };
  }

  private async release(assignmentId: string): Promise<void> {
    const owned = this.leases.get(assignmentId);
    if (!owned || owned.released) return;
    owned.released = true;
    this.leases.delete(assignmentId);
    const live = this.workers.get(owned.workerId);
    if (live && live.assignmentId === assignmentId) {
      live.assignmentId = undefined;
      live.requestId = undefined;
      if (live.worker.state === "ready") {
        live.lifecycle = "idle";
        if (!this.closed && live.invocations >= this.maxInvocations) {
          this.recycleCount += 1;
          this.lastRecycleReason = "invocation-limit";
          await this.retire(live, "invocation-limit", false);
        } else if (!this.closed) {
          this.idle.push(live.workerId);
        }
      }
    }
    await this.events?.publish({
      type: "worker-released",
      workerId: owned.workerId,
      payload: { assignmentId },
    });
    this.dispatchWaiter();
  }

  private dispatchWaiter(): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (!waiter) return;
    if (waiter.signal && waiter.abort) waiter.signal.removeEventListener("abort", waiter.abort);
    void this.acquire(waiter.signal).then(waiter.resolve, waiter.reject);
  }

  private async startWorker(): Promise<PooledWorker> {
    if (this.startFailures >= MAX_WORKER_START_FAILURES) {
      throw new ExecutorError("Worker manager stopped replacing workers after repeated start failures", false);
    }
    const worker = this.createWorker();
    const workerId = newWorkerId();
    const live: PooledWorker = {
      worker,
      workerId,
      lifecycle: "starting",
      environmentIdentity: this.environmentIdentity,
      protocolVersion: this.protocolVersion,
      reused: false,
      invocations: 0,
    };
    this.workers.set(workerId, live);
    this.createdCount += 1;
    this.peakWorkers = Math.max(this.peakWorkers, this.workers.size);
    this.lastWorkerId = workerId;
    await this.events?.publish({
      type: "worker-start",
      workerId,
      payload: { state: "starting" },
    });
    try {
      await worker.start();
      live.lifecycle = lifecycleOf(worker.state);
      this.startFailures = 0;
      await this.events?.publish({
        type: "worker-ready",
        workerId,
        payload: { pid: worker.pid, state: worker.state },
      });
      return live;
    } catch (error) {
      this.startFailures += 1;
      await this.retire(live, error instanceof Error ? error.message : String(error), true);
      throw error;
    }
  }

  private async retire(live: PooledWorker, message: string, failed: boolean): Promise<void> {
    const idleIndex = this.idle.indexOf(live.workerId);
    if (idleIndex >= 0) this.idle.splice(idleIndex, 1);
    if (failed) {
      live.lifecycle = "failed";
      await this.events?.publish({
        type: "worker-crashed",
        workerId: live.workerId,
        payload: { message, pid: live.worker.pid },
      });
      await this.events?.publish({
        type: "worker-error",
        workerId: live.workerId,
        payload: { message, pid: live.worker.pid },
      });
    } else {
      live.lifecycle = "stopping";
      await this.events?.publish({
        type: "worker-close",
        workerId: live.workerId,
        payload: { pid: live.worker.pid },
      });
    }
    try {
      await live.worker.close();
    } catch (error) {
      if (live.worker.state !== "closed") {
        await this.events?.publish({
          type: "worker-error",
          workerId: live.workerId,
          payload: { message: error instanceof Error ? error.message : String(error), pid: live.worker.pid },
        });
        throw this.terminationError(live, error);
      }
    }
    if (live.worker.state !== "closed") {
      const error = new Error(`Worker close finished in state '${live.worker.state}'`);
      await this.events?.publish({
        type: "worker-error",
        workerId: live.workerId,
        payload: { message: error.message, pid: live.worker.pid },
      });
      throw this.terminationError(live, error);
    }
    live.lifecycle = "terminated";
    await this.events?.publish({
      type: "worker-closed",
      workerId: live.workerId,
      payload: { pid: live.worker.pid },
    });
    await this.events?.publish({
      type: "worker-terminated",
      workerId: live.workerId,
      payload: { pid: live.worker.pid },
    });
    this.workers.delete(live.workerId);
    this.reserved = Math.max(0, this.reserved - 1);
    if (this.lastWorkerId === live.workerId) this.lastWorkerId = undefined;
    this.rejectPendingFor(live.workerId, message);
    this.dispatchWaiter();
  }

  private rejectPendingFor(workerId: string, message: string): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.workerId !== workerId || pending.settled) continue;
      pending.settled = true;
      this.pending.delete(requestId);
      void message;
    }
  }

  private terminationError(live: PooledWorker, error: unknown): ExecutorError {
    const detail = error instanceof Error ? error.message : String(error);
    return new ExecutorError(`Worker did not terminate: ${detail}`, false);
  }

  private async closePool(force: boolean): Promise<void> {
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.signal && waiter.abort) waiter.signal.removeEventListener("abort", waiter.abort);
      waiter.reject(force ? new CancelledError("Worker manager shut down") : new Error("Worker manager is closed"));
    }
    await this.events?.publish({
      type: "worker-pool-shutdown",
      payload: { force, workers: this.workers.size },
    });
    const live = [...this.workers.values()];
    const failures: Error[] = [];
    for (const item of live) {
      try {
        await this.retire(item, force ? "Worker manager forced shutdown" : "Worker closed", force);
      } catch (error) {
        failures.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    this.pending.clear();
    this.leases.clear();
    this.idle.length = 0;
    if (failures[0]) throw failures[0];
  }
}
