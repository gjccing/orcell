import { spawn, type ChildProcess } from "node:child_process";
import { delimiter, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { PreparedEnvironment } from "../../resources/types.js";
import { TimeoutError, abortError, requireTimeoutMs, throwIfAborted } from "../../runtime/errors.js";
import type {
  ExecutionEnvironmentInspection,
  InvocationIdentity,
  Worker,
  WorkerOutput,
  WorkerRequest,
  WorkerResponse,
  WorkerState,
} from "../../workers/types.js";
import { WORKER_PROTOCOL_VERSION } from "../../workers/types.js";

const STARTUP_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 2_000;

function workerScript(): string {
  return fileURLToPath(new URL("../../runners/artifact-worker.js", import.meta.url));
}

/** Persistent local Node.js worker using child_process IPC. */
export class NodeWorker implements Worker {
  state: WorkerState = "created";
  pid: number | undefined;
  private child: ChildProcess | undefined;
  private queued: unknown[] = [];
  private waitReady: ((message: unknown) => void) | undefined;
  private current: {
    request: WorkerRequest;
    resolve: (response: WorkerResponse) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    abort?: () => void;
    signal?: AbortSignal;
    onCandidate?: (ok: boolean) => void;
    candidateNoted: boolean;
  } | undefined;
  private readonly identities = new Map<string, InvocationIdentity>();
  private closing: Promise<void> | undefined;
  private execution: ExecutionEnvironmentInspection = { created: 0, active: 0, draining: 0, peak: 0 };
  private readonly onOutput: (output: WorkerOutput) => void;

  constructor(
    private readonly environment: PreparedEnvironment,
    onOutput?: (output: WorkerOutput) => void,
  ) {
    this.onOutput = onOutput ?? ((output) => {
      if (output.stream === "stdout") process.stdout.write(output.text);
      else process.stderr.write(output.text);
    });
  }

  async start(): Promise<void> {
    if (this.state !== "created" && this.state !== "closed" && this.state !== "failed") {
      throw new Error(`Worker cannot start from state '${this.state}'`);
    }
    this.state = "starting";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ORCELL_CWD: process.env.ORCELL_CWD ?? process.cwd(),
      ORCELL_WORKER_CWD: this.environment.path,
    };
    if (this.environment.executable !== process.execPath) {
      env.PATH = `${dirname(this.environment.executable)}${delimiter}${process.env.PATH ?? ""}`;
    }
    const child = spawn(this.environment.executable, [workerScript()], {
      cwd: this.environment.path,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      serialization: "advanced",
      env,
    });
    this.child = child;
    this.pid = child.pid;
    child.stdout?.on("data", (chunk: Buffer) => this.emitRaw("stdout", chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => this.emitRaw("stderr", chunk.toString("utf8")));
    child.on("message", (message: unknown) => this.onMessage(message));
    child.on("error", () => undefined);
    child.once("exit", (code, signal) => this.onExit(code, signal));
    child.once("disconnect", () => this.onDisconnect());
    try {
      await this.waitForReady(child);
      this.state = "ready";
    } catch (error) {
      this.state = "failed";
      await this.terminate(child);
      throw error;
    }
  }

  async invoke(
    request: WorkerRequest,
    signal?: AbortSignal,
    onCandidate?: (ok: boolean) => void,
  ): Promise<WorkerResponse> {
    if (this.state !== "ready" || !this.child) throw new Error(`Worker is not ready (${this.state})`);
    if (this.current) throw new Error("Worker is already handling an invocation");
    throwIfAborted(signal);
    const timeoutMs = requireTimeoutMs(request.timeoutMs, "Worker timeout");
    this.state = "busy";
    this.identities.set(request.requestId, request.identity);
    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        void this.timeout(request);
      }, timeoutMs);
      const abort = () => {
        void this.cancel(request);
      };
      this.current = { request, resolve, reject, timer, abort, signal, onCandidate, candidateNoted: false };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        if (!this.child?.connected) {
          this.failAndClose(new Error("Worker IPC send failed"));
          return;
        }
        this.child.send({ type: "invoke", ...request }, (error) => {
          if (!error) return;
          if (this.current?.request.requestId !== request.requestId) return;
          this.failAndClose(error instanceof Error ? error : new Error(String(error)));
        });
      } catch (error) {
        this.failAndClose(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  inspectExecution(): ExecutionEnvironmentInspection {
    return { ...this.execution };
  }

  async close(): Promise<void> {
    if (this.state === "closed") return;
    if (this.closing) {
      try {
        await this.closing;
        return;
      } catch {
        this.closing = undefined;
      }
    }
    this.closing = this.doClose();
    try {
      await this.closing;
    } catch (error) {
      this.closing = undefined;
      throw error;
    }
  }

  private async doClose(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closing";
    const child = this.child;
    this.failCurrent(new Error("Worker closed"));
    if (child && child.exitCode === null && child.signalCode === null) {
      if (child.connected) {
        try { child.send({ type: "close" }); } catch { /* The process may already be gone. */ }
      }
      await this.waitForExit(child, CLOSE_TIMEOUT_MS);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await this.waitForExit(child, CLOSE_TIMEOUT_MS);
    }
    const stillRunning = Boolean(child && child.exitCode === null && child.signalCode === null);
    if (stillRunning) {
      this.state = "failed";
      throw new Error("Worker did not terminate");
    }
    this.detach(child);
    this.child = undefined;
    this.identities.clear();
    this.execution = { ...this.execution, active: 0, draining: 0 };
    this.state = "closed";
  }

  private waitForReady(child: ChildProcess): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Worker startup timed out"));
      }, STARTUP_TIMEOUT_MS);
      const onReady = (message: unknown) => {
        if (!message || typeof message !== "object") return;
        const payload = message as { type?: string; protocolVersion?: string; pid?: number };
        if (payload.type !== "ready") return;
        cleanup();
        if (payload.protocolVersion !== WORKER_PROTOCOL_VERSION) {
          reject(new Error("Worker protocol version mismatch"));
          return;
        }
        if (typeof payload.pid === "number") this.pid = payload.pid;
        resolve();
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        reject(new Error(`Worker failed to start (exit=${code}, signal=${signal})`));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.waitReady = undefined;
        child.off("exit", onExit);
        child.off("error", onError);
      };
      this.waitReady = onReady;
      for (const message of this.queued) onReady(message);
      this.queued = [];
      child.once("exit", onExit);
      child.once("error", onError);
    });
  }

  private onMessage(message: unknown): void {
    if (this.waitReady) {
      this.waitReady(message);
      return;
    }
    if (this.state === "starting") {
      this.queued.push(message);
      return;
    }
    if (!message || typeof message !== "object") {
      this.failAndClose(new Error("Invalid IPC message"));
      return;
    }
    const payload = message as {
      type?: string;
      requestId?: string;
      stream?: "stdout" | "stderr";
      text?: string;
    } & Partial<WorkerResponse>;
    if (payload.type === "status") {
      const status = payload as {
        created?: number;
        active?: number;
        draining?: number;
        peak?: number;
      };
      this.execution = {
        created: typeof status.created === "number" ? status.created : this.execution.created,
        active: typeof status.active === "number" ? status.active : this.execution.active,
        draining: typeof status.draining === "number" ? status.draining : this.execution.draining,
        peak: typeof status.peak === "number" ? status.peak : this.execution.peak,
      };
      return;
    }
    if (payload.type === "output") {
      if ((payload.stream !== "stdout" && payload.stream !== "stderr") || typeof payload.text !== "string") {
        this.failAndClose(new Error("Invalid IPC message"));
        return;
      }
      if (payload.requestId && payload.requestId !== this.current?.request.requestId) return;
      this.emitTagged(payload.stream, payload.text, payload.requestId);
      return;
    }
    const current = this.current;
    if (payload.type === "error") {
      this.failAndClose(new Error(payload.error?.message ?? "Invalid IPC message"));
      return;
    }
    if (payload.type === "candidate") {
      if (!current || payload.requestId !== current.request.requestId || current.candidateNoted) return;
      current.candidateNoted = true;
      current.onCandidate?.(payload.ok === true);
      return;
    }
    if (!current) return;
    if (payload.type !== "result" || typeof payload.requestId !== "string") {
      this.failAndClose(new Error("Invalid IPC message"));
      return;
    }
    if (payload.requestId !== current.request.requestId) return;
    this.succeed({
      requestId: payload.requestId,
      ok: payload.ok === true,
      result: payload.result,
      changes: payload.changes,
      operations: payload.operations,
      error: payload.error,
    });
  }

  private emitTagged(stream: "stdout" | "stderr", text: string, requestId?: string): void {
    const identity = requestId ? this.identities.get(requestId) : undefined;
    this.onOutput({ stream, text, requestId: identity ? requestId : undefined, identity });
  }

  private emitRaw(stream: "stdout" | "stderr", text: string): void {
    this.onOutput({ stream, text });
  }

  private async timeout(request: WorkerRequest): Promise<void> {
    if (!this.current || this.current.request.requestId !== request.requestId) return;
    const label = request.kind === "code" ? `Cell '${request.identity.name}'` : "Expression";
    this.failAndClose(new TimeoutError(`${label} timed out after ${request.timeoutMs}ms`));
  }

  private async cancel(request: WorkerRequest): Promise<void> {
    if (!this.current || this.current.request.requestId !== request.requestId) return;
    this.failAndClose(abortError(this.current.signal));
  }

  private failAndClose(error: Error): void {
    this.state = "failed";
    this.failCurrent(error);
    void this.close().catch(() => undefined);
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.state === "closing" || this.state === "closed") return;
    this.state = "failed";
    this.failCurrent(new Error(`Worker exited unexpectedly (exit=${code}, signal=${signal})`));
  }

  private onDisconnect(): void {
    if (this.state === "closing" || this.state === "closed" || this.state === "failed") return;
    this.state = "failed";
    this.failCurrent(new Error("Worker IPC disconnected"));
    void this.close().catch(() => undefined);
  }

  private succeed(response: WorkerResponse): void {
    const current = this.current;
    if (!current) return;
    this.clearCurrent();
    this.identities.delete(response.requestId);
    this.state = "ready";
    current.resolve(response);
  }

  private failCurrent(error: Error): void {
    const current = this.current;
    if (!current) return;
    this.clearCurrent();
    this.identities.delete(current.request.requestId);
    if (this.state === "busy") this.state = "failed";
    current.reject(error);
  }

  private clearCurrent(): void {
    const current = this.current;
    this.current = undefined;
    if (!current) return;
    clearTimeout(current.timer);
    if (current.abort && current.signal) current.signal.removeEventListener("abort", current.abort);
  }

  private waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async terminate(child: ChildProcess): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await this.waitForExit(child, CLOSE_TIMEOUT_MS);
    this.detach(child);
  }

  private detach(child: ChildProcess | undefined): void {
    if (!child) return;
    child.removeAllListeners();
    child.on("error", () => undefined);
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
  }
}

export function createNodeWorker(
  environment: PreparedEnvironment,
  onOutput?: (output: WorkerOutput) => void,
): NodeWorker {
  return new NodeWorker(environment, onOutput);
}
