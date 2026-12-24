import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import type { WorkerRequest, WorkerResponse } from "../workers/types.js";
import { WORKER_PROTOCOL_VERSION } from "../workers/types.js";

interface ExecutionThread {
  worker: Worker;
  requestId: string;
  settled: boolean;
}

const threads = new Set<ExecutionThread>();
let active: ExecutionThread | undefined;
let created = 0;
let peak = 0;

function send(message: unknown): void {
  if (!process.send) throw new Error("Worker IPC channel is missing");
  process.send(message);
}

function invocationScript(): string {
  return fileURLToPath(new URL("./invocation-worker.js", import.meta.url));
}

function threadEnv(): NodeJS.ProcessEnv {
  return { ...process.env };
}

function report(): void {
  const draining = [...threads].filter((item) => item.settled).length;
  send({
    type: "status",
    created,
    active: active && !active.settled ? 1 : 0,
    draining,
    peak,
    live: threads.size,
  });
}

function fail(requestId: string, error: unknown): WorkerResponse {
  return {
    requestId,
    ok: false,
    error: {
      message: error instanceof Error ? error.message : String(error),
      name: error instanceof Error ? error.name : "Error",
    },
  };
}

async function stopThreads(): Promise<void> {
  const live = [...threads];
  await Promise.all(live.map(async (item) => {
    try {
      await item.worker.terminate();
    } catch {
      /* The thread may already have exited. */
    }
  }));
  threads.clear();
  active = undefined;
}

function startInvocation(request: WorkerRequest): void {
  if (active && !active.settled) {
    send({ type: "result", ...fail(request.requestId, new Error("Worker is already handling an invocation")) });
    return;
  }
  const worker = new Worker(invocationScript(), {
    workerData: request,
    env: threadEnv(),
  });
  const execution: ExecutionThread = { worker, requestId: request.requestId, settled: false };
  threads.add(execution);
  active = execution;
  created += 1;
  peak = Math.max(peak, threads.size);
  report();

  worker.on("message", (message: unknown) => {
    if (!message || typeof message !== "object") return;
    const payload = message as {
      type?: string;
      requestId?: string;
      stream?: "stdout" | "stderr";
      text?: string;
    } & Partial<WorkerResponse>;
    if (payload.type === "output") {
      if ((payload.stream !== "stdout" && payload.stream !== "stderr") || typeof payload.text !== "string") return;
      send({
        type: "output",
        stream: payload.stream,
        text: payload.text,
        requestId: payload.requestId ?? execution.requestId,
      });
      return;
    }
    if (payload.type !== "result" || payload.requestId !== execution.requestId || execution.settled) return;
    execution.settled = true;
    if (active === execution) active = undefined;
    report();
    send({
      type: "result",
      requestId: payload.requestId,
      ok: payload.ok === true,
      result: payload.result,
      changes: payload.changes,
      operations: payload.operations,
      error: payload.error,
    });
  });

  worker.on("error", (error) => {
    if (execution.settled) return;
    execution.settled = true;
    if (active === execution) active = undefined;
    report();
    send({ type: "result", ...fail(execution.requestId, error) });
  });

  worker.on("exit", (code) => {
    threads.delete(execution);
    if (!execution.settled) {
      execution.settled = true;
      if (active === execution) active = undefined;
      if (code !== 0) {
        process.exit(code ?? 1);
      }
      report();
      send({ type: "result", ...fail(execution.requestId, new Error("Worker exited unexpectedly")) });
      return;
    }
    report();
  });
}

if (!process.send) {
  console.error("Worker IPC channel is missing");
  process.exit(1);
}

const cwd = process.env.ORCELL_WORKER_CWD;
if (cwd) process.chdir(cwd);

process.on("disconnect", () => {
  void stopThreads().finally(() => process.exit(0));
});

process.on("message", (message: unknown) => {
  void (async () => {
    if (!message || typeof message !== "object") {
      send({ type: "error", error: { message: "Invalid IPC message" } });
      return;
    }
    const payload = message as { type?: string } & Partial<WorkerRequest>;
    if (payload.type === "close") {
      await stopThreads();
      process.exit(0);
    }
    if (payload.type !== "invoke" || typeof payload.requestId !== "string") {
      send({ type: "error", requestId: payload.requestId, error: { message: "Invalid IPC message" } });
      return;
    }
    if (payload.protocolVersion !== WORKER_PROTOCOL_VERSION) {
      send({ type: "result", ...fail(payload.requestId, new Error("Unsupported worker protocol version")) });
      return;
    }
    try {
      startInvocation(payload as WorkerRequest);
    } catch (error) {
      send({ type: "result", ...fail(payload.requestId, error) });
    }
  })();
});

send({ type: "ready", protocolVersion: WORKER_PROTOCOL_VERSION, pid: process.pid });
