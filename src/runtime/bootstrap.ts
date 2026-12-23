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

async function closeWorkers(workers: WorkerManager | undefined): Promise<unknown> {
  if (!workers) return undefined;
  try {
    await workers.close();
    return undefined;
  } catch (error) {
    return error;
  }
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

function joinMessages(...parts: Array<string | undefined>): string {
  return parts.filter(Boolean).join("; ");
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
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", onExternalAbort);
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
  let workers: WorkerManager | undefined;
  let runtime: Runtime | undefined;
  let workersOwned = false;
  let terminal = false;
  const cancel = () => {
    controller.abort();
    runtime?.cancelContainers();
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);

  const closeUnownedWorkers = async (): Promise<void> => {
    if (workersOwned) return;
    const workerError = await closeWorkers(workers);
    workers = undefined;
    if (workerError) reportObservability(workerError);
  };

  const publishTerminal = async (
    event:
      | { type: "run-end"; payload: { status: "succeeded"; result?: unknown } }
      | { type: "run-error"; payload: { status: "failed"; message: string } }
      | { type: "run-cancelled"; payload: { status: "cancelled"; message: string } },
  ): Promise<void> => {
    if (terminal) return;
    terminal = true;
    try {
      await events.publish(event);
    } catch (error) {
      reportObservability(error);
    }
  };

  try {
    options.onReady?.(handle);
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
      close: () => workers!.close(),
    });
    workersOwned = true;
    const result = await run(session.runtime);
    if (controller.signal.aborted) throw new CancelledError();
    const cleanup = await runtime.finishContainers("succeeded");
    const cleanupError = runtime.cleanupFailure(cleanup);
    if (cleanupError) throw cleanupError;
    if (controller.signal.aborted || runtime.lifecycle.outcome === "cancelled") throw new CancelledError();
    if (runtime.lifecycle.outcome && runtime.lifecycle.outcome !== "succeeded") {
      throw new Error(`Run finished with container outcome '${runtime.lifecycle.outcome}'`);
    }
    await publishTerminal({ type: "run-end", payload: { status: "succeeded", result } });
    return result;
  } catch (error) {
    let cleanupMessage: string | undefined;
    if (runtime) {
      try {
        const cleanup = await runtime.failContainers(error);
        cleanupMessage = runtime.cleanupFailure(cleanup)?.message;
      } catch (cleanupError) {
        reportObservability(cleanupError);
      }
    }
    await closeUnownedWorkers();
    const cancelled = controller.signal.aborted || isCancelled(error);
    await publishTerminal(cancelled
      ? {
        type: "run-cancelled",
        payload: {
          status: "cancelled",
          message: joinMessages(asError(error).message || new CancelledError().message, cleanupMessage),
        },
      }
      : {
        type: "run-error",
        payload: { status: "failed", message: joinMessages(asError(error).message, cleanupMessage) },
      });
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (runtime) {
      try {
        await runtime.finishContainers(controller.signal.aborted ? "cancelled" : "failed");
      } catch (cleanupError) {
        reportObservability(cleanupError);
      }
    }
    await closeUnownedWorkers();
    try {
      await events.close();
    } catch (error) {
      reportObservability(error);
    }
  }
}
