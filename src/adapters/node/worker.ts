import { spawn, type ChildProcess } from "node:child_process";
import { delimiter, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { PreparedEnvironment } from "../../resources/types.js";
import type { RuntimeLogger } from "../../runtime/executor.js";
import type {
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
  } | undefined;
  private readonly onOutput: (output: WorkerOutput) => void;

  constructor(
    private readonly environment: PreparedEnvironment,
    onOutput?: (output: WorkerOutput) => void,
    private readonly logger?: RuntimeLogger,
  ) {
    this.onOutput = onOutput ?? (() => undefined);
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
      env,
    });
    this.child = child;
    this.pid = child.pid;
    child.stdout?.on("data", (chunk: Buffer) => this.emit("stdout", chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => this.emit("stderr", chunk.toString("utf8")));
    child.on("message", (message: unknown) => this.onMessage(message));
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

  async invoke(request: WorkerRequest): Promise<WorkerResponse> {
    if (this.state !== "ready" || !this.child) throw new Error(`Worker is not ready (${this.state})`);
    if (this.current) throw new Error("Worker is already handling an invocation");
    this.state = "busy";
    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        void this.timeout(request);
      }, request.timeoutMs);
      this.current = { request, resolve, reject, timer };
      try {
        this.child?.send({ type: "invoke", ...request });
      } catch (error) {
        this.finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async close(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "closing";
    const child = this.child;
    this.failCurrent(new Error("Worker closed"));
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.send({ type: "close" }); } catch { /* The process may already be gone. */ }
      await this.waitForExit(child, CLOSE_TIMEOUT_MS);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await this.waitForExit(child, CLOSE_TIMEOUT_MS);
    }
    this.detach(child);
    this.child = undefined;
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
    const current = this.current;
    if (!current) return;
    if (!message || typeof message !== "object") {
      this.finish(new Error("Invalid IPC message"));
      return;
    }
    const payload = message as { type?: string } & Partial<WorkerResponse>;
    if (payload.type === "error") {
      this.finish(new Error(payload.error?.message ?? "Invalid IPC message"));
      return;
    }
    if (payload.type !== "result" || typeof payload.requestId !== "string") {
      this.finish(new Error("Invalid IPC message"));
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

  private emit(stream: "stdout" | "stderr", text: string): void {
    const identity = this.current?.request.identity;
    this.onOutput({ stream, text, identity });
    if (identity?.kind === "code" && identity.name) {
      void this.logger?.write(stream, { cell: identity.name, text });
    }
  }

  private async timeout(request: WorkerRequest): Promise<void> {
    if (!this.current || this.current.request.requestId !== request.requestId) return;
    const label = request.kind === "code" ? `Cell '${request.identity.name}'` : "Expression";
    this.state = "failed";
    this.finish(new Error(`${label} timed out after ${request.timeoutMs}ms`));
    if (this.child) {
      this.child.kill("SIGKILL");
      await this.waitForExit(this.child, CLOSE_TIMEOUT_MS);
    }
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
  }

  private succeed(response: WorkerResponse): void {
    const current = this.current;
    if (!current) return;
    this.clearCurrent();
    this.state = "ready";
    current.resolve(response);
  }

  private finish(error: Error): void {
    const current = this.current;
    if (!current) return;
    this.clearCurrent();
    if (this.state === "busy") this.state = "failed";
    current.reject(error);
  }

  private failCurrent(error: Error): void {
    if (this.current) this.finish(error);
  }

  private clearCurrent(): void {
    const current = this.current;
    this.current = undefined;
    if (!current) return;
    clearTimeout(current.timer);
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
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
  }
}

export function createNodeWorker(
  environment: PreparedEnvironment,
  logger?: RuntimeLogger,
): NodeWorker {
  return new NodeWorker(environment, (output) => {
    if (output.stream === "stdout") process.stdout.write(output.text);
    else process.stderr.write(output.text);
  }, logger);
}
