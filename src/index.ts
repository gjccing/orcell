import { randomUUID } from "node:crypto";
import { RunStateProjector, type RunSnapshot } from "./events.js";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadWorkflow } from "./workflow-source.js";
import { snapshotInputValues, type InputValues } from "./runtime/input-output.js";
import { runWithoutRuntimeContext } from "./runtime/runtime-binding.js";
import { XmlParseError } from "./xml-parse.js";
import {
  buildWorkflowArtifact,
  type WorkflowArtifact,
} from "./workflow-artifact.js";
import { CancellationError } from "./runtime/cancellation.js";
import {
  createTrace,
  type ObservationOptions,
  type Trace,
  type RunMonitor,
} from "./runtime/observability.js";

export { validateWorkflow, WorkflowStructureError } from "./workflow-source.js";
export type { WorkflowEvent } from "./runtime/observability.js";
export type { InputValues };
export type { WorkflowArtifact };
export { CancellationError, XmlParseError };

export type WorkflowRunOptions = ObservationOptions & {
  signal?: AbortSignal;
};

export async function buildWorkflow(
  sourcePath: string,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  return buildWorkflowArtifact(await loadWorkflow(sourcePath), outputDirectory);
}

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

export function startWorkflow(
  entryPath: string,
  supplied: InputValues = {},
  options: WorkflowStartOptions = {},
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
  }, { runId, projector, listeners, autoPath: logPath === undefined }).finally(() => {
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
      if (!done) listeners.add(listener);
      return () => { listeners.delete(listener); };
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

async function executeWorkflow(
  entryPath: string,
  supplied: InputValues,
  options: WorkflowRunOptions,
  monitor?: RunMonitor,
): Promise<unknown> {
  const path = resolve(entryPath);
  const signal = options.signal;
  return runWithoutRuntimeContext(async () => {
    const trace = createTrace(path, options, monitor);
    try {
      const input = snapshotInputValues(supplied);
      const loaded = await import(pathToFileURL(path).href);
      if (typeof loaded.default !== "function") {
        throw new Error("Workflow entry default export must be a function");
      }

      const run = loaded.default as (
        supplied: InputValues,
        options: { signal?: AbortSignal; trace?: Trace },
      ) => Promise<unknown>;
      const result = await run(input, {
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
