import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import type { WorkerRequest, WorkerResponse } from "../workers/types.js";
import { WORKER_PROTOCOL_VERSION } from "../workers/types.js";

type ExecutionPhase = "running" | "received" | "terminating" | "terminated" | "finalized";

interface ExecutionThread {
  worker: Worker;
  requestId: string;
  phase: ExecutionPhase;
  candidate?: WorkerResponse;
  expectedExit: boolean;
  exited: boolean;
  published: boolean;
  terminatePromise?: Promise<void>;
  finalization?: Promise<void>;
  exitWaiters: Array<() => void>;
}

const THREAD_TERMINATION_TIMEOUT_MS = 2_000;

const threads = new Set<ExecutionThread>();
let active: ExecutionThread | undefined;
let created = 0;
let peak = 0;
let closing = false;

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

function liveThreads(): ExecutionThread[] {
  return [...threads].filter((item) => item.phase !== "finalized");
}

function report(): void {
  const live = liveThreads();
  const draining = live.filter((item) => item.phase === "terminating" || item.phase === "terminated").length;
  const running = live.filter((item) => item.phase === "running" || item.phase === "received").length;
  send({
    type: "status",
    created,
    active: running,
    draining,
    peak,
    live: live.length,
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

function waitForExit(execution: ExecutionThread): Promise<void> {
  if (execution.exited) return Promise.resolve();
  return new Promise((resolve) => {
    execution.exitWaiters.push(resolve);
  });
}

function markExited(execution: ExecutionThread): void {
  if (execution.exited) return;
  execution.exited = true;
  const waiters = execution.exitWaiters.splice(0);
  for (const waiter of waiters) waiter();
}

async function terminateAndConfirm(execution: ExecutionThread): Promise<void> {
  if (execution.exited || execution.worker.threadId === -1) {
    markExited(execution);
    return;
  }
  if (!execution.terminatePromise) {
    execution.expectedExit = true;
    execution.terminatePromise = execution.worker.terminate().then(() => undefined, () => undefined);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), THREAD_TERMINATION_TIMEOUT_MS);
  });
  const outcome = await Promise.race([
    Promise.all([execution.terminatePromise, waitForExit(execution)]).then(() => "exited" as const),
    timedOut,
  ]);
  if (timer) clearTimeout(timer);
  if (execution.exited) return;
  if (outcome === "timeout") {
    throw new Error("Invocation thread did not terminate");
  }
  await waitForExit(execution);
}

function publish(execution: ExecutionThread): void {
  if (execution.published || closing) return;
  execution.published = true;
  const candidate = execution.candidate ?? fail(execution.requestId, new Error("Worker exited unexpectedly"));
  send({
    type: "result",
    requestId: candidate.requestId,
    ok: candidate.ok === true,
    result: candidate.result,
    changes: candidate.changes,
    operations: candidate.operations,
    error: candidate.error,
  });
}

function releaseThread(execution: ExecutionThread): void {
  threads.delete(execution);
  if (active === execution) active = undefined;
  execution.worker.removeAllListeners();
}

async function runFinalization(execution: ExecutionThread): Promise<void> {
  execution.phase = "terminating";
  report();
  try {
    await terminateAndConfirm(execution);
  } catch {
    if (execution.candidate && execution.candidate.ok !== true) {
      releaseThread(execution);
      report();
      publish(execution);
      execution.phase = "finalized";
    }
    process.exit(1);
  }
  execution.phase = "terminated";
  releaseThread(execution);
  report();
  publish(execution);
  execution.phase = "finalized";
}

function finalize(execution: ExecutionThread): Promise<void> {
  if (!execution.finalization) execution.finalization = runFinalization(execution);
  return execution.finalization;
}

function acceptCandidate(execution: ExecutionThread, candidate: WorkerResponse): void {
  if (execution.phase !== "running") return;
  execution.candidate = candidate;
  execution.phase = "received";
  report();
  send({
    type: "candidate",
    requestId: candidate.requestId,
    ok: candidate.ok === true,
  });
  void finalize(execution);
}

async function stopThreads(): Promise<void> {
  closing = true;
  const live = [...threads];
  await Promise.all(live.map(async (item) => {
    item.expectedExit = true;
    try {
      await terminateAndConfirm(item);
    } catch {
      /* The supervisor is shutting down. */
    }
    item.phase = "finalized";
  }));
  threads.clear();
  active = undefined;
}

function startInvocation(request: WorkerRequest): void {
  if (closing || threads.size > 0 || active) {
    send({ type: "result", ...fail(request.requestId, new Error("Worker is already handling an invocation")) });
    return;
  }
  let worker: Worker;
  try {
    worker = new Worker(invocationScript(), {
      workerData: request,
      env: threadEnv(),
    });
  } catch (error) {
    send({ type: "result", ...fail(request.requestId, error) });
    return;
  }
  const execution: ExecutionThread = {
    worker,
    requestId: request.requestId,
    phase: "running",
    expectedExit: false,
    exited: false,
    published: false,
    exitWaiters: [],
  };
  threads.add(execution);
  active = execution;
  created += 1;
  peak = Math.max(peak, liveThreads().length);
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
      if (execution.phase !== "running") return;
      if ((payload.stream !== "stdout" && payload.stream !== "stderr") || typeof payload.text !== "string") return;
      send({
        type: "output",
        stream: payload.stream,
        text: payload.text,
        requestId: payload.requestId ?? execution.requestId,
      });
      return;
    }
    if (payload.type !== "result" || payload.requestId !== execution.requestId) return;
    acceptCandidate(execution, {
      requestId: payload.requestId,
      ok: payload.ok === true,
      result: payload.result,
      changes: payload.changes,
      operations: payload.operations,
      error: payload.error,
    });
  });

  worker.on("error", (error) => {
    if (execution.phase !== "running") return;
    acceptCandidate(execution, fail(execution.requestId, error));
  });

  worker.on("exit", (code) => {
    markExited(execution);
    if (execution.phase !== "running") return;
    queueMicrotask(() => {
      if (execution.phase !== "running") return;
      if (code !== 0 && !execution.expectedExit) {
        process.exit(code ?? 1);
      }
      acceptCandidate(execution, fail(execution.requestId, new Error("Worker exited unexpectedly")));
    });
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
