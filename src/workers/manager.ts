import { randomUUID } from "node:crypto";
import { newWorkerId } from "../events/identity.js";
import type { EventPublisher } from "../events/publisher.js";
import { ExecutorError, abortError, requireTimeoutMs, throwIfAborted } from "../runtime/errors.js";
import type { Worker, WorkerRequest, WorkerResponse, WorkerState } from "./types.js";
import { WORKER_PROTOCOL_VERSION } from "./types.js";

export const DEFAULT_INVOCATION_TIMEOUT_MS = 120_000;

interface LiveWorker {
  worker: Worker;
  workerId: string;
}

/** Run-scoped worker manager. It starts a worker lazily and never retries a cell. */
export class WorkerManager {
  private live: LiveWorker | undefined;
  private starting: Promise<LiveWorker> | undefined;
  private closed = false;
  private closing: Promise<void> | undefined;
  private retiring: Promise<void> | undefined;

  constructor(
    private readonly createWorker: () => Worker,
    private readonly events?: EventPublisher,
  ) {}

  get state(): WorkerState {
    if (this.closed) return "closed";
    return this.live?.worker.state ?? "created";
  }

  get pid(): number | undefined {
    return this.live?.worker.pid;
  }

  get workerId(): string | undefined {
    return this.live?.workerId;
  }

  async invoke(
    request: Omit<WorkerRequest, "requestId" | "protocolVersion">,
    signal?: AbortSignal,
  ): Promise<WorkerResponse> {
    if (this.closed) throw new Error("Worker manager is closed");
    throwIfAborted(signal);
    requireTimeoutMs(request.timeoutMs, "Worker timeout");
    const live = await this.ensureWorker();
    if (live.worker.state === "busy") throw new Error("Worker is already handling an invocation");
    const payload: WorkerRequest = {
      ...request,
      requestId: randomUUID(),
      protocolVersion: WORKER_PROTOCOL_VERSION,
    };
    try {
      const response = await live.worker.invoke(payload, signal);
      if (response.requestId !== payload.requestId) {
        await this.retire(live, "Worker response did not match the request id");
        throw new Error("Worker response did not match the request id");
      }
      return response;
    } catch (error) {
      if (signal?.aborted) {
        const failure = abortError(signal);
        await this.retire(live, failure.message);
        throw failure;
      }
      if (live.worker.state !== "ready") {
        await this.retire(live, error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = this.closeWorker();
    return this.closing;
  }

  private async ensureWorker(): Promise<LiveWorker> {
    if (this.retiring) await this.retiring;
    if (this.live && (this.live.worker.state === "ready" || this.live.worker.state === "busy")) return this.live;
    if (this.starting) return this.starting;
    this.starting = this.startWorker();
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async startWorker(): Promise<LiveWorker> {
    if (this.live) await this.retire(this.live, "Worker is not ready");
    const worker = this.createWorker();
    const workerId = newWorkerId();
    const live = { worker, workerId };
    this.live = live;
    await this.events?.publish({
      type: "worker-start",
      workerId,
      payload: { state: "starting" },
    });
    try {
      await worker.start();
      await this.events?.publish({
        type: "worker-ready",
        workerId,
        payload: { pid: worker.pid, state: worker.state },
      });
      return live;
    } catch (error) {
      await this.retire(live, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async retire(live: LiveWorker, message: string): Promise<void> {
    if (this.retiring) {
      await this.retiring;
      if (this.live !== live) return;
    }
    this.retiring = this.finishWorker(live, message, true);
    try {
      await this.retiring;
    } finally {
      this.retiring = undefined;
    }
  }

  private terminationError(live: LiveWorker, error: unknown): ExecutorError {
    const detail = error instanceof Error ? error.message : String(error);
    return new ExecutorError(`Worker did not terminate: ${detail}`, false);
  }

  private async finishWorker(live: LiveWorker, message: string, failed: boolean): Promise<void> {
    if (failed) {
      await this.events?.publish({
        type: "worker-error",
        workerId: live.workerId,
        payload: { message, pid: live.worker.pid },
      });
    } else {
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
    await this.events?.publish({
      type: "worker-closed",
      workerId: live.workerId,
      payload: { pid: live.worker.pid },
    });
    if (this.live === live) this.live = undefined;
  }

  private async closeWorker(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    if (this.retiring) await this.retiring;
    const live = this.live;
    if (!live) return;
    await this.finishWorker(live, "Worker closed", false);
  }
}
