import { randomUUID } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { finished } from "node:stream/promises";
import {
  getRuntimeContext,
  runWithoutRuntimeContext,
} from "./runtime-binding.js";
import type { ContainerLifecycle } from "./container-lifecycle.js";
import type { TaskIdentity, TaskOutcome } from "./task.js";

type Terminal = "completed" | "failed" | "cancelled";
type EventData =
  | { type: "workflow.started" }
  | { type: "workflow.input"; input: unknown }
  | { type: `workflow.${Terminal}`; durationMs: number }
  | { type: "task.input"; taskId: string; input: unknown }
  | (TaskIdentity & { parentTaskId?: string } & (
      | { type: "task.started" }
      | { type: `task.${Terminal}`; durationMs?: number }
    ));

export type WorkflowEvent = Readonly<EventData & {
  runId: string;
  entryPath: string;
  sequence: number;
  timestamp: string;
  output?: unknown;
  error?: string;
}>;

export type ObservationOptions = {
  onEvent?: (event: WorkflowEvent) => void;
  logPath?: string;
  includeValues?: boolean;
  onLogError?: (error: unknown) => void;
};

function message(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return "[unprintable error]";
  }
}

export function createTrace(entryPath: string, options: ObservationOptions) {
  const { onEvent, logPath, includeValues, onLogError } = options;
  if (!onEvent && logPath === undefined) return undefined;

  const runId = randomUUID();
  const start = performance.now();
  let sequence = 0;
  let stream: WriteStream | undefined;
  let flushed: Promise<void> | undefined;
  let root: ContainerLifecycle | undefined;

  function report(error: unknown) {
    try {
      if (onLogError) {
        void Promise.resolve(onLogError(error)).catch(() => {});
      } else {
        process.emitWarning(message(error), { code: "ORCELL_LOG_ERROR" });
      }
    } catch {
      // A diagnostic callback must never replace the workflow outcome.
    }
  }

  if (logPath !== undefined) {
    try {
      stream = createWriteStream(logPath, { flags: "a", mode: 0o600 });
      flushed = finished(stream).catch(report);
    } catch (error) {
      report(error);
    }
  }

  function serialize(event: WorkflowEvent): string {
    try {
      return JSON.stringify(event);
    } catch (error) {
      // Structured-cloneable data can contain cycles or BigInt. Preserve the
      // event and its correlation fields even when JSON cannot encode values.
      report(error);
      return JSON.stringify({
        ...event, input: undefined, output: undefined, valuesOmitted: true,
      });
    }
  }

  function deliver(event: WorkflowEvent) {
    if (stream?.writable) {
      try {
        stream.write(serialize(event) + "\n");
      } catch (error) {
        report(error);
      }
    }
    if (onEvent) {
      try {
        void Promise.resolve(onEvent(event)).catch(report);
      } catch (error) {
        report(error);
      }
    }
  }

  function emit(data: EventData, outcome?: TaskOutcome) {
    const metadata = {
      runId,
      entryPath,
      sequence: ++sequence,
      timestamp: new Date().toISOString(),
      ...data,
    };
    // Finish the transition and leave the task binding before inspecting
    // arbitrary failure reasons or invoking subscribers.
    runWithoutRuntimeContext(() => queueMicrotask(() => {
      if (outcome?.status === "failed") {
        deliver({ ...metadata, error: message(outcome.error) });
      } else if (includeValues && outcome?.status === "completed") {
        try {
          deliver({ ...metadata, output: structuredClone(outcome.result) });
        } catch (error) {
          report(error);
          deliver(metadata);
        }
      } else {
        deliver(metadata);
      }
    }));
  }

  emit({ type: "workflow.started" });
  return {
    attach(lifecycle: ContainerLifecycle) {
      root = lifecycle;
    },
    input: includeValues ? (read: () => unknown) => {
      try {
        const taskId = getRuntimeContext()?.taskId;
        const input = structuredClone(read());
        emit(taskId === undefined
          ? { type: "workflow.input", input }
          : { type: "task.input", taskId, input });
      } catch (error) {
        runWithoutRuntimeContext(() => queueMicrotask(() => report(error)));
      }
    } : undefined,
    task(identity: TaskIdentity) {
      const parentTaskId = getRuntimeContext()?.taskId;
      const fields = parentTaskId ? { ...identity, parentTaskId } : identity;
      let started: number | undefined;
      return {
        start() {
          started = performance.now();
          emit({ ...fields, type: "task.started" });
        },
        settle(outcome: TaskOutcome) {
          emit({
            ...fields, type: `task.${outcome.status}`,
            ...(started !== undefined && { durationMs: performance.now() - started }),
          }, outcome);
        },
      };
    },
    finish(outcome: Exclude<TaskOutcome, { status: "cancelled" }>) {
      const status = root?.getStatus() === "cancelled" ? "cancelled" : outcome.status;
      emit({ type: `workflow.${status}`, durationMs: performance.now() - start },
        status === "cancelled" ? undefined : outcome);
    },
    async flush() {
      // All queued event deliveries precede this continuation.
      await Promise.resolve();
      stream?.end();
      await flushed;
    },
  };
}

export type Trace = NonNullable<ReturnType<typeof createTrace>>;
