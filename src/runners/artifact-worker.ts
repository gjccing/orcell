import { AsyncLocalStorage } from "node:async_hooks";
import { pathToFileURL } from "node:url";
import { argumentAt, readInput } from "../runtime/context.js";
import { readReturn, readReturns, readState, writableStateKey } from "../runtime/path.js";
import { cloneJsonValue } from "../triggers/json.js";
import { cloneContextSnapshot } from "../workers/snapshot.js";
import type { ContextSnapshot, WorkerRequest, WorkerResponse } from "../workers/types.js";
import { WORKER_PROTOCOL_VERSION } from "../workers/types.js";

interface CodeWf {
  getState(path: string): unknown;
  setState(path: string, value: unknown): void;
  getReturn(path: string): unknown;
  getReturns(path: string): unknown[];
  env(key: string): string | undefined;
  arg(index: number): string | undefined;
  args(): string[];
  input(name: string): unknown;
  trigger(): unknown;
}

const requests = new AsyncLocalStorage<{ requestId: string }>();

function jsonClone<T>(value: T, label = "Worker value"): T {
  if (value === undefined) return value;
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") {
    return cloneJsonValue(value, label) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => jsonClone(item, `${label}[${index}]`)) as T;
  }
  if (typeof value === "object") {
    const cloned: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      cloned[key] = jsonClone(item, `${label}.${key}`);
    }
    return cloned as T;
  }
  return cloneJsonValue(value, label) as T;
}

function send(message: unknown): void {
  if (!process.send) throw new Error("Worker IPC channel is missing");
  process.send(message);
}

function chunkText(chunk: unknown, encoding?: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof Uint8Array) {
    const label = typeof encoding === "string" ? encoding : "utf8";
    return Buffer.from(chunk).toString(label as BufferEncoding);
  }
  return String(chunk);
}

function hookStream(stream: "stdout" | "stderr"): void {
  const target = process[stream];
  const original = target.write.bind(target);
  target.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
    const text = chunkText(chunk, encoding);
    const requestId = requests.getStore()?.requestId;
    try {
      send({ type: "output", stream, text, ...(requestId ? { requestId } : {}) });
    } catch {
      return original(chunk as string, encoding as BufferEncoding, callback as () => void);
    }
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") done();
    return true;
  }) as typeof target.write;
}

function createCodeContext(snapshot: ContextSnapshot): {
  wf: CodeWf;
  changes: Record<string, unknown>;
  operations: { method: string; key: string; value?: unknown }[];
} {
  const states = snapshot.states.map((scope) => ({ ...scope }));
  const current = states.at(-1) ?? {};
  const changes: Record<string, unknown> = {};
  const operations: { method: string; key: string; value?: unknown }[] = [];
  const wf: CodeWf = {
    getState: (path) => {
      const value = readState(states, snapshot.scopes, path);
      operations.push({ method: "getState", key: path, value });
      return value;
    },
    setState: (path, value) => {
      const key = writableStateKey(path, snapshot.scopes);
      current[key] = value;
      changes[key] = value;
      operations.push({ method: "setState", key: path, value });
    },
    getReturn: (path) => readReturn(snapshot.returns, snapshot.scopes, path),
    getReturns: (path) => readReturns(snapshot.returns, snapshot.scopes, path),
    env: (key) => process.env[key],
    arg: (index) => argumentAt(snapshot.args ?? [], index),
    args: () => [...(snapshot.args ?? [])],
    input: (name) => readInput(snapshot.inputs ?? {}, name),
    trigger: () => snapshot.trigger === undefined ? undefined : jsonClone(snapshot.trigger),
  };
  return { wf, changes, operations };
}

function createExpressionContext(snapshot: ContextSnapshot): {
  wf: CodeWf;
  operations: { method: string; key: string; value?: unknown }[];
} {
  const states = snapshot.states.map((scope) => ({ ...scope }));
  const operations: { method: string; key: string; value?: unknown }[] = [];
  const wf: CodeWf = {
    getState: (path) => {
      const value = readState(states, snapshot.scopes, path);
      operations.push({ method: "getState", key: path, value });
      return value;
    },
    setState: () => {
      throw new Error("Expression cannot change workflow state");
    },
    getReturn: (path) => readReturn(snapshot.returns, snapshot.scopes, path),
    getReturns: (path) => readReturns(snapshot.returns, snapshot.scopes, path),
    env: (key) => process.env[key],
    arg: (index) => argumentAt(snapshot.args ?? [], index),
    args: () => [...(snapshot.args ?? [])],
    input: (name) => readInput(snapshot.inputs ?? {}, name),
    trigger: () => snapshot.trigger === undefined ? undefined : jsonClone(snapshot.trigger),
  };
  return { wf, operations };
}

async function execute(request: WorkerRequest): Promise<WorkerResponse> {
  const snapshot = cloneContextSnapshot(request.snapshot);
  const cwd = process.env.ORCELL_WORKER_CWD;
  if (cwd) process.chdir(cwd);
  const href = `${pathToFileURL(request.artifact.path).href}?invocation=${encodeURIComponent(request.requestId)}`;
  const mod: unknown = await import(href);
  const entry = (mod as { default?: unknown }).default;
  if (typeof entry !== "function") {
    throw new TypeError(request.kind === "code"
      ? "Code cell must export default function(wf)"
      : "Expression must export default function(wf)");
  }
  if (request.kind === "expression") {
    const context = createExpressionContext(snapshot);
    const value: unknown = await entry(context.wf);
    return {
      requestId: request.requestId,
      ok: true,
      result: value === undefined ? undefined : jsonClone(value),
      operations: jsonClone(context.operations),
    };
  }
  const context = createCodeContext(snapshot);
  const value: unknown = await entry(context.wf);
  return {
    requestId: request.requestId,
    ok: true,
    result: value === undefined ? undefined : jsonClone(value),
    changes: jsonClone(context.changes),
    operations: jsonClone(context.operations),
  };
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

if (!process.send) {
  console.error("Worker IPC channel is missing");
  process.exit(1);
}

hookStream("stdout");
hookStream("stderr");

process.on("disconnect", () => {
  process.exit(0);
});

process.on("message", (message: unknown) => {
  void (async () => {
    if (!message || typeof message !== "object") {
      send({ type: "error", error: { message: "Invalid IPC message" } });
      return;
    }
    const payload = message as { type?: string } & Partial<WorkerRequest>;
    if (payload.type === "close") {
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
      const response = await requests.run({ requestId: payload.requestId }, () => execute(payload as WorkerRequest));
      send({ type: "result", ...response });
    } catch (error) {
      try {
        send({ type: "result", ...fail(payload.requestId, error) });
      } catch (serializeError) {
        send({ type: "result", ...fail(payload.requestId, serializeError) });
      }
    }
  })();
});

send({ type: "ready", protocolVersion: WORKER_PROTOCOL_VERSION, pid: process.pid });
