import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createDefaultRuntime } from "../executors/defaults.js";
import { verifyArtifact } from "../builder/lookup.js";
import type { BuildResult } from "../builder/types.js";
import type { PreparedEnvironment, ReadyRecord } from "../resources/types.js";
import { newRunId } from "../events/identity.js";
import { JsonlEventSink } from "../events/jsonl.js";
import { RunStateProjector, type RunSnapshot } from "../events/projector.js";
import { EventPublisher } from "../events/publisher.js";
import type { EventListener, NodeCatalogEntry } from "../events/types.js";
import { RUNTIME_ABI_VERSION } from "../generator/version.js";
import { WorkflowContext } from "./context.js";
import { CancelledError, asError, isCancelled } from "./errors.js";
import type { Runtime } from "./session.js";
import type { WorkerManager } from "../workers/manager.js";

export interface GeneratedRunPayload {
  workflow: string;
  cells: number;
  environment: PreparedEnvironment;
  build: BuildResult;
  version: string | null;
  programIdentity?: string;
  runtimeAbi?: string;
  nodes?: NodeCatalogEntry[];
}

export interface RunHandle {
  readonly runId: string;
  readonly logPath: string;
  readonly signal: AbortSignal;
  subscribe(listener: EventListener): () => void;
  getRunSnapshot(): RunSnapshot;
  abort(): void;
}

export interface RunOptions {
  signal?: AbortSignal;
  logPath?: string;
  subscribe?: EventListener;
  onReady?: (handle: RunHandle) => void;
}

async function closeWorkers(workers: WorkerManager | undefined): Promise<void> {
  if (!workers) return;
  await workers.close();
}

async function assertRunnable(payload: GeneratedRunPayload): Promise<void> {
  if (payload.runtimeAbi !== RUNTIME_ABI_VERSION) {
    throw new Error(`Generated program runtime ABI '${payload.runtimeAbi ?? "missing"}' is incompatible with '${RUNTIME_ABI_VERSION}'`);
  }
  if (!payload.environment?.path) throw new Error("Generated program is missing its prepared environment");
  try {
    await access(payload.environment.path);
  } catch {
    throw new Error(`Prepared environment '${payload.environment.path}' is missing`);
  }
  let ready: ReadyRecord;
  try {
    ready = JSON.parse(await readFile(join(payload.environment.path, ".ready.json"), "utf8")) as ReadyRecord;
  } catch {
    throw new Error(`Prepared environment '${payload.environment.path}' is missing a ready record`);
  }
  if (ready.resolvedIdentity !== payload.environment.resolvedIdentity) {
    throw new Error(`Prepared environment identity '${payload.environment.resolvedIdentity}' does not match ready record '${ready.resolvedIdentity}'`);
  }
  if (ready.requirementsIdentity !== payload.environment.requirementsIdentity) {
    throw new Error(`Prepared environment requirements identity '${payload.environment.requirementsIdentity}' does not match ready record '${ready.requirementsIdentity}'`);
  }
  if (!payload.build || payload.build.environmentIdentity !== payload.environment.resolvedIdentity) {
    throw new Error("Build result environment identity does not match the prepared environment");
  }
  if (!Array.isArray(payload.build.artifacts)) {
    throw new Error("Generated program is missing artifact references");
  }
  for (const artifact of payload.build.artifacts) {
    await verifyArtifact(payload.environment, artifact);
  }
}

function reportObservability(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  try {
    process.stderr.write(`Observability error: ${message}\n`);
  } catch {
    /* Observability failure must not replace the workflow result. */
  }
}

/** Initialize context, events, runtime, and the run worker lifecycle. It does not interpret a workflow. */
export async function executeGeneratedProgram(
  payload: GeneratedRunPayload,
  args: readonly string[],
  run: (runtime: Runtime) => Promise<unknown>,
  options: RunOptions = {},
): Promise<unknown> {
  const wf = new WorkflowContext(args);
  const events = new EventPublisher(newRunId());
  const jsonl = new JsonlEventSink(options.logPath);
  const projector = new RunStateProjector();
  events.addSink(jsonl);
  events.addSink(projector);
  const controller = new AbortController();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  if (options.subscribe) events.subscribe(options.subscribe);
  const handle: RunHandle = {
    runId: events.runId,
    logPath: jsonl.path,
    signal: controller.signal,
    subscribe: (listener) => events.subscribe(listener),
    getRunSnapshot: () => projector.snapshot(),
    abort: () => controller.abort(),
  };
  options.onReady?.(handle);
  let workers: WorkerManager | undefined;
  let runtime: Runtime | undefined;
  let terminal = false;
  const cancel = () => {
    controller.abort();
    runtime?.cancelContainers();
    void closeWorkers(workers);
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    await assertRunnable(payload);
    if (controller.signal.aborted) throw new CancelledError();
    const session = createDefaultRuntime(wf, payload.environment, events, payload.build, controller.signal, projector);
    workers = session.workers;
    runtime = session.runtime;
    await events.publish({
      type: "run-start",
      programIdentity: payload.programIdentity,
      payload: {
        workflow: payload.workflow,
        cells: payload.cells,
        environment: {
          lang: payload.environment.language,
          version: payload.version,
          runtime: `${payload.environment.runtime}@${payload.environment.runtimeVersion}`,
          hash: payload.environment.requirementsIdentity,
        },
        ...(payload.programIdentity ? { programIdentity: payload.programIdentity } : {}),
        ...(payload.runtimeAbi ? { runtimeAbi: payload.runtimeAbi } : {}),
        ...(payload.nodes ? { nodes: payload.nodes } : {}),
      },
    });
    await runtime.openRoot();
    runtime.lifecycle.ownRoot({
      name: "worker-manager",
      close: () => closeWorkers(workers),
    });
    const result = await run(session.runtime);
    const cleanup = await runtime.finishContainers("succeeded");
    const cleanupError = runtime.cleanupFailure(cleanup);
    await closeWorkers(workers);
    workers = undefined;
    if (cleanupError) throw cleanupError;
    if (!terminal) {
      terminal = true;
      await events.publish({ type: "run-end", payload: { status: "succeeded", result } });
    }
    return result;
  } catch (error) {
    if (runtime) {
      try {
        await runtime.failContainers(error);
      } catch (cleanupError) {
        reportObservability(cleanupError);
      }
    }
    await closeWorkers(workers);
    workers = undefined;
    if (!terminal) {
      terminal = true;
      if (controller.signal.aborted || isCancelled(error)) {
        await events.publish({
          type: "run-cancelled",
          payload: { status: "cancelled", message: asError(error).message || new CancelledError().message },
        });
      } else {
        await events.publish({
          type: "run-error",
          payload: { status: "failed", message: asError(error).message },
        });
      }
    }
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    if (runtime) {
      try {
        await runtime.finishContainers(controller.signal.aborted ? "cancelled" : "failed");
      } catch (cleanupError) {
        reportObservability(cleanupError);
      }
    }
    await closeWorkers(workers);
    try {
      await events.close();
    } catch (error) {
      reportObservability(error);
    }
  }
}
