import { randomUUID } from "node:crypto";
import type { RuntimeLogger } from "../runtime/executor.js";
import type { Worker, WorkerRequest, WorkerResponse, WorkerState } from "./types.js";
import { WORKER_PROTOCOL_VERSION } from "./types.js";

export const DEFAULT_INVOCATION_TIMEOUT_MS = 120_000;

/** Run-scoped worker manager. It starts a worker lazily and never retries a cell. */
export class WorkerManager {
  private worker: Worker | undefined;
  private starting: Promise<Worker> | undefined;
  private closed = false;
  private closing: Promise<void> | undefined;

  constructor(
    private readonly createWorker: () => Worker,
    private readonly logger?: RuntimeLogger,
  ) {}

  get state(): WorkerState {
    if (this.closed) return "closed";
    return this.worker?.state ?? "created";
  }

  get pid(): number | undefined {
    return this.worker?.pid;
  }

  async invoke(request: Omit<WorkerRequest, "requestId" | "protocolVersion">): Promise<WorkerResponse> {
    if (this.closed) throw new Error("Worker manager is closed");
    const worker = await this.ensureWorker();
    if (worker.state === "busy") throw new Error("Worker is already handling an invocation");
    const payload: WorkerRequest = {
      ...request,
      requestId: randomUUID(),
      protocolVersion: WORKER_PROTOCOL_VERSION,
    };
    try {
      const response = await worker.invoke(payload);
      if (response.requestId !== payload.requestId) {
        await this.failWorker(worker, "Worker response did not match the request id");
        throw new Error("Worker response did not match the request id");
      }
      return response;
    } catch (error) {
      if (worker.state === "failed" || worker.state === "closed") this.worker = undefined;
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = this.closeWorker();
    return this.closing;
  }

  private async ensureWorker(): Promise<Worker> {
    if (this.worker && (this.worker.state === "ready" || this.worker.state === "busy")) return this.worker;
    if (this.starting) return this.starting;
    this.starting = this.startWorker();
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async startWorker(): Promise<Worker> {
    if (this.worker) {
      await this.worker.close().catch(() => undefined);
      this.worker = undefined;
    }
    const worker = this.createWorker();
    this.worker = worker;
    await this.logger?.write("worker-start", { state: "starting" });
    try {
      await worker.start();
      await this.logger?.write("worker-ready", { pid: worker.pid, state: worker.state });
      return worker;
    } catch (error) {
      this.worker = undefined;
      await worker.close().catch(() => undefined);
      await this.logger?.write("worker-error", { message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  private async failWorker(worker: Worker, message: string): Promise<void> {
    await this.logger?.write("worker-error", { message, pid: worker.pid });
    await worker.close().catch(() => undefined);
    if (this.worker === worker) this.worker = undefined;
  }

  private async closeWorker(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    if (!worker) return;
    await this.logger?.write("worker-close", { pid: worker.pid });
    await worker.close();
  }
}
