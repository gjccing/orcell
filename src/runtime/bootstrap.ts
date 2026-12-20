import { createDefaultRuntime } from "../executors/defaults.js";
import type { BuildResult } from "../builder/types.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { WorkflowContext } from "./context.js";
import { RunLogger } from "./logger.js";
import type { Runtime } from "./session.js";
import type { WorkerManager } from "../workers/manager.js";

export interface GeneratedRunPayload {
  workflow: string;
  cells: number;
  environment: PreparedEnvironment;
  build: BuildResult;
  version: string | null;
}

async function closeWorkers(workers: WorkerManager | undefined): Promise<void> {
  if (!workers) return;
  await workers.close();
}

/** Initialize context, logger, runtime, and the run worker lifecycle. It does not interpret a workflow. */
export async function executeGeneratedProgram(
  payload: GeneratedRunPayload,
  args: readonly string[],
  run: (runtime: Runtime, logger: RunLogger) => Promise<unknown>,
): Promise<unknown> {
  const wf = new WorkflowContext(args);
  const logger = new RunLogger();
  let workers: WorkerManager | undefined;
  const cancel = () => {
    void closeWorkers(workers);
  };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const session = createDefaultRuntime(wf, payload.environment, logger, payload.build);
    workers = session.workers;
    await logger.write("run-start", {
      workflow: payload.workflow,
      cells: payload.cells,
      environment: {
        lang: payload.environment.language,
        version: payload.version,
        runtime: `${payload.environment.runtime}@${payload.environment.runtimeVersion}`,
        hash: payload.environment.requirementsIdentity,
      },
    });
    const result = await run(session.runtime, logger);
    await logger.write("run-end", { result });
    return result;
  } catch (error) {
    await logger.write("run-error", { message: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await closeWorkers(workers);
    await logger.flush();
  }
}
