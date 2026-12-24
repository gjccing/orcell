import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { argumentAt, readInput } from "../runtime/context.js";
import { readReturn, readReturns, readState, writableStateKey } from "../runtime/path.js";
import { cloneJsonValue } from "../triggers/json.js";
import { cloneContextSnapshot } from "../workers/snapshot.js";
import type { ContextSnapshot, WorkerRequest, WorkerResponse } from "../workers/types.js";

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

function post(message: unknown): void {
  if (!parentPort) throw new Error("Invocation execution environment is missing");
  parentPort.postMessage(message);
}

function chunkText(chunk: unknown, encoding?: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof Uint8Array) {
    const label = typeof encoding === "string" ? encoding : "utf8";
    return Buffer.from(chunk).toString(label as BufferEncoding);
  }
  return String(chunk);
}

function hookStream(stream: "stdout" | "stderr", requestId: string): void {
  const target = process[stream];
  const original = target.write.bind(target);
  target.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
    const text = chunkText(chunk, encoding);
    try {
      post({ type: "output", stream, text, requestId });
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
  const mod: unknown = await import(pathToFileURL(request.artifact.path).href);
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

const request = workerData as WorkerRequest;

if (!parentPort || !request || typeof request.requestId !== "string") {
  throw new Error("Invocation request is missing");
}

hookStream("stdout", request.requestId);
hookStream("stderr", request.requestId);

let posted = false;

function finish(response: WorkerResponse): void {
  if (posted) return;
  posted = true;
  post({ type: "result", ...response });
}

process.on("unhandledRejection", (reason) => {
  if (!posted) finish(fail(request.requestId, reason));
});

try {
  finish(await execute(request));
} catch (error) {
  try {
    finish(fail(request.requestId, error));
  } catch (serializeError) {
    finish(fail(request.requestId, serializeError));
  }
}
