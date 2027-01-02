import { assertJsonValue } from "./json-value.js";
import type { ResourceOutcome } from "./resource-registry.js";
import { captureConsole, type ConsoleLevel } from "./console-events.js";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { mkdirSync, createWriteStream, type WriteStream } from "node:fs";
import { finished } from "node:stream/promises";
import {
  getRuntimeContext,
  runWithoutRuntimeContext,
} from "./runtime-binding.js";
import type { ContainerLifecycle } from "./container-lifecycle.js";
import type { TaskIdentity, TaskOutcome } from "./task.js";

type Terminal = "completed" | "failed" | "cancelled";
export type DefinitionInfo = {
  sourcePath?: string;
  definitionIdentity?: string;
};

export type NodeInfo = DefinitionInfo & {
  childSourcePath?: string;
  childDefinitionIdentity?: string;
  nodeKey: string;
  nodeId?: string;
  nodeKind: "scope" | "step";
  line?: number;
  column?: number;
  src?: string;
  export?: string;
};

type ContainerInfo = DefinitionInfo & {
  instanceId: string;
  parentInstanceId?: string;
  taskId?: string;
};

type EventData =
  | { type: "workflow.definition"; sourcePath: string; programIdentity: string; definitionIdentity?: string; nodes: NodeInfo[]; nodeVersion: string; pid: number }
  | (ContainerInfo & { type: "container.started" | "container.draining" |
      `container.${Terminal}` | "output.started" | `output.${Terminal}`; durationMs?: number })
  | { type: "resource.retained" | "resource.releasing" | "resource.released" | "resource.failed";
      instanceId: string; resourceId: number; keepsAlive?: boolean; taskId?: string; durationMs?: number }
  | (TaskIdentity & { type: "stdout" | "stderr"; level: ConsoleLevel; text: string; parentTaskId?: string })
  | (TaskIdentity & { type: "context.node.committed"; nodeId: string })
  | (ContainerInfo & { type: "container.returned" })
  | { type: "workflow.started" }
  | { type: "container.input"; instanceId: string; input: unknown }
  | { type: "workflow.input"; input: unknown }
  | { type: `workflow.${Terminal}`; durationMs: number }
  | { type: "task.input"; taskId: string; input: unknown }
  | (TaskIdentity & { parentTaskId?: string } & (
      | { type: "task.started" }
      | { type: `task.${Terminal}`; durationMs?: number; stepIdentity?: string }
    ));

export type WorkflowEvent = Readonly<EventData & {
  schemaVersion: 2;
  runId: string;
  entryPath: string;
  sequence: number;
  timestamp: string;
  output?: unknown;
  error?: string;
  reason?: string;
  valuesOmitted?: boolean;
  omissionReason?: string;
}>;

export type EventSink = {
  write(event: WorkflowEvent): void | Promise<void>;
  flush?(): void | Promise<void>;
  close?(): void | Promise<void>;
};

export type ObservationOptions = {
  eventSink?: EventSink;
  onEvent?: (event: WorkflowEvent) => void;
  logPath?: string;
  includeValues?: boolean;
  captureConsole?: boolean;
  onLogError?: (error: unknown) => void;
};

function message(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return "[unprintable error]";
  }
}

export type RunMonitor = {
  runId: string;
  projector: { apply(event: WorkflowEvent): void };
  listeners: Set<NonNullable<ObservationOptions["onEvent"]>>;
  autoPath: boolean;
};

// Cooperative watermark for serial sink writes, independent of snapshot history.
const sinkWatermark = 64;

export function createTrace(entryPath: string, options: ObservationOptions, monitor?: RunMonitor) {
  const { onEvent, logPath, includeValues, onLogError, eventSink } = options;
  if (!monitor && !onEvent && !eventSink && logPath === undefined) return undefined;

  const runId = monitor?.runId ?? randomUUID();
  const recording = options.captureConsole ? captureConsole() : undefined;
  const start = performance.now();
  const stepSources = new Map<string, string>();
  let sequence = 0;
  let pending = Promise.resolve();
  let queued = 0;
  let draining = false;
  let paused: Promise<void> | undefined;
  let resume: (() => void) | undefined;
  let stream: WriteStream | undefined;
  let flushed: Promise<void> | undefined;
  let root: ContainerLifecycle | undefined;
  let rootCancellation: Extract<TaskOutcome, { status: "cancelled" }> | undefined;

  // Share one pause across producers. A synchronous burst can overshoot the
  // watermark. Never gate cancellation, disposal or event delivery itself.
  function backpressure() {
    if (!draining && queued < sinkWatermark) return;
    return paused ??= new Promise<void>(resolve => { resume = resolve; });
  }

  function unblock() {
    resume?.();
    paused = resume = undefined;
  }

  function drained() {
    draining = false;
    if (queued < sinkWatermark) unblock();
  }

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
      if (monitor?.autoPath) mkdirSync(dirname(logPath), { recursive: true });
      stream = createWriteStream(logPath, { flags: "a", mode: 0o600 });
      stream.on("drain", drained);
      flushed = finished(stream, { cleanup: true }).catch(report).finally(() => {
        stream?.off("drain", drained);
        drained();
      });
    } catch (error) {
      report(error);
    }
  }

  function serialize(event: WorkflowEvent): string {
    try {
      if ("input" in event && !event.valuesOmitted) assertJsonValue(event.input);
      if ("output" in event) assertJsonValue(event.output);
      return JSON.stringify(event);
    } catch (error) {
      report(error);
      return JSON.stringify({
        ...event, input: undefined, output: undefined, valuesOmitted: true, omissionReason: message(error),
      });
    }
  }

  function deliver(event: WorkflowEvent) {
    // Project the same child input (including omission metadata) that replay reads.
    // Listeners and sinks still receive their structured-clone snapshots.
    const childInputLine = event.type === "container.input" && stream?.writable && monitor
      ? serialize(event) : undefined;
    if (monitor) {
      try {
        monitor.projector.apply(childInputLine === undefined ? event : JSON.parse(childInputLine));
      } catch (error) {
        report(error);
      }
      for (const listener of [...monitor.listeners]) {
        try {
          void Promise.resolve(listener(structuredClone(event))).catch(report);
        } catch (error) {
          report(error);
        }
      }
    }
    if (stream?.writable) {
      try {
        if (!stream.write((childInputLine ?? serialize(event)) + "\n")) draining = true;
      } catch (error) {
        report(error);
      }
    }
    if (eventSink) {
      try {
        const copy = structuredClone(event);
        queued++;
        pending = pending.then(async () => {
          try { await eventSink.write(copy); } catch (error) { report(error); }
          queued--;
          if (!draining && queued < sinkWatermark) unblock();
        });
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

  function emit(data: EventData & Pick<WorkflowEvent, "valuesOmitted" | "omissionReason">, outcome?: TaskOutcome) {
    const metadata = {
      schemaVersion: 2 as const,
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
      } else if (outcome?.status === "cancelled") {
        let reason = "Cancelled";
        try {
          reason = message(outcome.reason.reason ?? outcome.reason);
        } catch {
          // User-supplied reasons may have throwing accessors.
        }
        deliver({ ...metadata, reason });
      } else if (includeValues && outcome?.status === "completed") {
        try {
          deliver({ ...metadata, output: structuredClone(outcome.result) });
        } catch (error) {
          report(error);
          deliver({ ...metadata, valuesOmitted: true, omissionReason: message(error) });
        }
      } else {
        deliver(metadata);
      }
    }));
  }

  emit({ type: "workflow.started" });
  return {
    backpressure, unblock,
    definition(sourcePath: string, nodes: NodeInfo[], definitionIdentity: string) {
      emit({ type: "workflow.definition", sourcePath, definitionIdentity, programIdentity: definitionIdentity, nodes, nodeVersion: process.version, pid: process.pid });
    },
    container(instanceId: string, parentInstanceId?: string, definition?: DefinitionInfo) {
      const taskId = getRuntimeContext()?.taskId;
      const fields = { ...definition, instanceId, ...(parentInstanceId && { parentInstanceId }), ...(taskId && { taskId }) };
      const start = performance.now();
      let outputStart = 0;
      emit({ ...fields, type: "container.started" });
      return {
        backpressure,
        draining() {
          unblock();
          emit({ ...fields, type: "container.draining" });
        },
        outputStart() {
          outputStart = performance.now();
          emit({ ...fields, type: "output.started" });
        },
        outputEnd(outcome: TaskOutcome) {
          emit({ ...fields, type: `output.${outcome.status}`, durationMs: performance.now() - outputStart }, outcome.status === "completed" ? undefined : outcome);
        },
        end(outcome: TaskOutcome) {
          if (outcome.status === "completed") emit({ ...fields, type: "container.returned" });
          if (!parentInstanceId && outcome.status === "cancelled") rootCancellation = outcome;
          emit({ ...fields, type: `container.${outcome.status}`, durationMs: performance.now() - start }, outcome.status === "completed" ? undefined : outcome);
        },
        retain(resourceId: number, keepsAlive = true) {
          const taskId = getRuntimeContext()?.taskId;
          const resource = { instanceId, resourceId, ...(taskId && { taskId }) };
          let releasing = 0;
          emit({ ...resource, type: "resource.retained", ...(!keepsAlive && { keepsAlive }) });
          return {
            release() {
              releasing = performance.now();
              emit({ ...resource, type: "resource.releasing" });
            },
            end(outcome: ResourceOutcome) {
              emit({ ...resource, type: `resource.${outcome.status}`, durationMs: performance.now() - releasing },
                outcome.status === "failed" ? outcome : undefined);
            },
          };
        },
      };
    },
    attach(lifecycle: ContainerLifecycle) {
      root = lifecycle;
    },
    input: includeValues ? (read: () => unknown, instanceId?: string) => {
      const taskId = getRuntimeContext()?.taskId;
      const fields = instanceId !== undefined
        ? { type: "container.input" as const, instanceId }
        : taskId === undefined
        ? { type: "workflow.input" as const }
        : { type: "task.input" as const, taskId };
      try {
        emit({ ...fields, input: structuredClone(read()) });
      } catch (error) {
        emit({ ...fields, input: undefined, valuesOmitted: true, omissionReason: message(error) });
        runWithoutRuntimeContext(() => queueMicrotask(() => report(error)));
      }
    } : undefined,
    stepSource(digest: string) {
      const taskId = getRuntimeContext()?.taskId;
      if (taskId) stepSources.set(taskId, digest);
    },
    task(identity: TaskIdentity, signal: AbortSignal) {
      const parentTaskId = getRuntimeContext()?.taskId;
      const fields = parentTaskId ? { ...identity, parentTaskId } : identity;
      recording?.bind(signal, (level, text) => emit({
        ...fields, type: level === "warn" || level === "error" ? "stderr" : "stdout",
        level, text,
      }));
      let started: number | undefined;
      return {
        start() {
          started = performance.now();
          emit({ ...fields, type: "task.started" });
        },
        committed(nodeId: string) {
          emit({ ...fields, type: "context.node.committed", nodeId });
        },
        settle(outcome: TaskOutcome) {
          const stepIdentity = stepSources.get(identity.taskId);
          stepSources.delete(identity.taskId);
          emit({
            ...(stepIdentity && { stepIdentity }),
            ...fields, type: `task.${outcome.status}`,
            ...(started !== undefined && { durationMs: performance.now() - started }),
          }, outcome);
        },
      };
    },
    finish(outcome: Exclude<TaskOutcome, { status: "cancelled" }>) {
      recording?.close();
      const status = root?.getStatus() === "cancelled" ? "cancelled" : outcome.status;
      root = undefined;
      emit({ type: `workflow.${status}`, durationMs: performance.now() - start },
        status === "cancelled" ? rootCancellation : outcome);
    },
    async flush() {
      // All queued event deliveries precede this continuation.
      await Promise.resolve();
      stream?.end();
      await flushed;
      if (eventSink) {
        await pending;
        try { await eventSink.flush?.(); } catch (error) { report(error); }
        try { await eventSink.close?.(); } catch (error) { report(error); }
      }
    },
  };
}

export type Trace = NonNullable<ReturnType<typeof createTrace>>;
export type ContainerTrace = ReturnType<Trace["container"]>;
