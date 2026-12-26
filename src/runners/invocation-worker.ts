import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { argumentAt, readInput } from "../runtime/context.js";
import { readReturn, readReturns, readState, writableStateKey } from "../runtime/path.js";
import { cloneJsonValue, cloneRuntimeValue } from "../json.js";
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

function cloneOperations(
  operations: { method: string; key: string; value?: unknown }[],
): { method: string; key: string; value?: unknown }[] {
  return operations.map((operation, index) => {
    const cloned: { method: string; key: string; value?: unknown } = {
      method: operation.method,
      key: operation.key,
    };
    if (operation.value !== undefined) {
      cloned.value = cloneRuntimeValue(operation.value, `Worker operation ${index}`);
    }
    return cloned;
  });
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
    trigger: () => snapshot.trigger === undefined ? undefined : cloneJsonValue(snapshot.trigger, "Worker trigger"),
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
    trigger: () => snapshot.trigger === undefined ? undefined : cloneJsonValue(snapshot.trigger, "Worker trigger"),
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
      result: cloneRuntimeValue(value, "Worker result"),
      operations: cloneOperations(context.operations),
    };
  }
  const context = createCodeContext(snapshot);
  const value: unknown = await entry(context.wf);
  return {
    requestId: request.requestId,
    ok: true,
    result: cloneRuntimeValue(value, "Worker result"),
    changes: cloneRuntimeValue(context.changes, "Worker changes") as Record<string, unknown>,
    operations: cloneOperations(context.operations),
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
  process.exit(0);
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
