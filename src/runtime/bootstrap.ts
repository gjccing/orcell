import { createDefaultRuntime } from "../executors/defaults.js";
import type { BuildResult } from "../builder/types.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { newRunId } from "../events/identity.js";
import { JsonlEventSink } from "../events/jsonl.js";
import { RunStateProjector } from "../events/projector.js";
import { EventPublisher } from "../events/publisher.js";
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
}

async function closeWorkers(workers: WorkerManager | undefined): Promise<void> {
  if (!workers) return;
  await workers.close();
}

/** Initialize context, events, runtime, and the run worker lifecycle. It does not interpret a workflow. */
export async function executeGeneratedProgram(
  payload: GeneratedRunPayload,
  args: readonly string[],
  run: (runtime: Runtime) => Promise<unknown>,
): Promise<unknown> {
  const wf = new WorkflowContext(args);
  const events = new EventPublisher(newRunId());
  const jsonl = new JsonlEventSink();
  const projector = new RunStateProjector();
  events.addSink(jsonl);
  events.addSink(projector);
  const controller = new AbortController();
  let workers: WorkerManager | undefined;
  let terminal = false;
  const cancel = () => {
    controller.abort();
    void closeWorkers(workers);
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const session = createDefaultRuntime(wf, payload.environment, events, payload.build, controller.signal, projector);
    workers = session.workers;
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
      },
    });
    const result = await run(session.runtime);
    await closeWorkers(workers);
    workers = undefined;
    if (!terminal) {
      terminal = true;
      await events.publish({ type: "run-end", payload: { status: "succeeded", result } });
    }
    return result;
  } catch (error) {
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
    await closeWorkers(workers);
    await events.close();
  }
}
