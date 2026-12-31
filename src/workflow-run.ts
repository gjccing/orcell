import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { RunStateProjector, type RunSnapshot } from "./events.js";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { snapshotInputValues, type InputValues } from "./runtime/input-output.js";
import { runWithoutRuntimeContext } from "./runtime/runtime-binding.js";
import {
  createTrace,
  type ObservationOptions,
  type Trace,
  type RunMonitor,
} from "./runtime/observability.js";

export type WorkflowRunOptions = ObservationOptions & {
  signal?: AbortSignal;
};

export type RunHandle = {
  readonly runId: string;
  readonly logPath?: string;
  readonly signal: AbortSignal;
  readonly result: Promise<unknown>;
  getRunSnapshot(): RunSnapshot;
  subscribe(listener: NonNullable<ObservationOptions["onEvent"]>): () => void;
  abort(reason?: unknown): void;
};

export type WorkflowStartOptions = Omit<WorkflowRunOptions, "logPath"> & {
  logPath?: string | false;
  logDirectory?: string;
  historyLimit?: number;
};

export type EntryFunction = (
  supplied: InputValues,
  options: { signal?: AbortSignal; trace?: Trace; runtime: typeof runWithoutRuntimeContext },
) => Promise<unknown>;

// A retained unsubscribe function must not keep a finished run or listener alive.
function unsubscribeFrom(listeners: RunMonitor["listeners"], ref: WeakRef<NonNullable<ObservationOptions["onEvent"]>>) {
  return () => {
    const listener = ref.deref();
    if (listener) listeners.delete(listener);
  };
}

export function startEntry(
  entryPath: string,
  supplied: InputValues,
  options: WorkflowStartOptions,
  entry?: EntryFunction,
): RunHandle {
  const { logPath, logDirectory, historyLimit, ...runOptions } = options;
  const runId = randomUUID();
  const controller = new AbortController();
  const signal = runOptions.signal
    ? AbortSignal.any([runOptions.signal, controller.signal])
    : controller.signal;
  const projector = new RunStateProjector({ limit: historyLimit });
  const listeners: RunMonitor["listeners"] = new Set();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = logPath === false
    ? undefined
    : resolve(logPath ?? resolve(logDirectory ?? ".workflow", `${stamp}-${runId}.jsonl`));
  let done = false;
  const result = executeWorkflow(entryPath, supplied, {
    ...runOptions, signal, logPath: path,
  }, { runId, projector, listeners, autoPath: logPath === undefined }, entry).finally(() => {
    done = true;
    listeners.clear();
  });

  return {
    runId, signal, result, logPath: path,
    getRunSnapshot() {
      const snapshot = projector.snapshot();
      if (snapshot.sequence === 0) {
        snapshot.runId = runId;
        snapshot.status = "running";
      }
      return snapshot;
    },
    subscribe(listener) {
      if (done) return () => {};
      listeners.add(listener);
      return unsubscribeFrom(listeners, new WeakRef(listener));
    },
    abort(reason) {
      if (!done && !projector.isTerminal()) controller.abort(reason);
    },
  };
}

export function runWorkflow(
  entryPath: string,
  supplied: InputValues = {},
  options: WorkflowRunOptions = {},
): Promise<unknown> {
  return executeWorkflow(entryPath, supplied, options);
}

// The caller can mutate inputs as soon as startWorkflow returns. Consult the
// artifact contract before that first snapshot can erase a prototype or key.
let lastContracts: { path: string; labels?: Map<string, string> } | undefined;
function inputContracts(entryPath: string): Map<string, string> | undefined {
  if (entryPath === lastContracts?.path) return lastContracts.labels;
  let labels: Map<string, string> | undefined;
  try {
    labels = new Map(JSON.parse(readFileSync(entryPath + ".inputs.json", "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  lastContracts = { path: entryPath, labels };
  return labels;
}

async function executeWorkflow(
  entryPath: string,
  supplied: InputValues,
  options: WorkflowRunOptions,
  monitor?: RunMonitor,
  entry?: EntryFunction,
): Promise<unknown> {
  const path = resolve(entryPath);
  const signal = options.signal;
  return runWithoutRuntimeContext(async () => {
    const trace = createTrace(path, options, monitor);
    try {
      const labels = Object.getOwnPropertyNames(supplied).length ? inputContracts(path) : undefined;
      const input = snapshotInputValues(supplied, labels);
      const run: EntryFunction = entry ?? (await import(pathToFileURL(path).href)).default;
      if (typeof run !== "function") {
        throw new Error("Workflow entry default export must be a function");
      }

      const result = await run(input, {
        runtime: runWithoutRuntimeContext,
        ...(signal && { signal }),
        ...(trace && { trace }),
      });
      trace?.finish({ status: "completed", result });
      return result;
    } catch (error) {
      trace?.finish({ status: "failed", error });
      throw error;
    } finally {
      if (trace) await trace.flush();
    }
  });
}
