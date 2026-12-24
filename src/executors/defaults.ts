import { NodeExpressionEvaluator } from "../adapters/node/expression.js";
import { createNodeWorker } from "../adapters/node/worker.js";
import type { BuildResult } from "../builder/types.js";
import { loggedScope } from "../events/identity.js";
import type { EventPublisher } from "../events/publisher.js";
import type { RunStateProjector } from "../events/projector.js";
import { CodeExecutor } from "./code.js";
import { LlmExecutor } from "./llm.js";
import { ExecutorRegistry } from "../runtime/registry.js";
import { Runtime } from "../runtime/session.js";
import { ContainerLifecycle } from "../runtime/container-execution.js";
import type { WorkflowContext } from "../runtime/context.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { WorkerManager } from "../workers/manager.js";
import type { WorkerManagerOptions, WorkerOutput } from "../workers/types.js";
import { systemClock } from "../runtime/clock.js";
import { createDefaultTriggerRegistry } from "../triggers/defaults.js";
import type { TriggerRegistry } from "../triggers/registry.js";

export interface RuntimeSession {
  runtime: Runtime;
  workers: WorkerManager;
}

function publishOutput(events: EventPublisher, workers: WorkerManager, output: WorkerOutput): void {
  if (output.stream === "stdout") process.stdout.write(output.text);
  else process.stderr.write(output.text);
  const identity = output.identity;
  void events.publish({
    type: output.stream,
    workerId: workers.workerId,
    requestId: output.requestId,
    nodeId: identity?.nodeId,
    visitId: identity?.visitId,
    attemptId: identity?.attemptId,
    payload: {
      text: output.text,
      ...(identity?.kind === "code" && identity.name ? { cell: identity.name } : {}),
      ...(identity?.scopes ? { scope: loggedScope(identity.scopes) } : {}),
    },
  });
}

/** Composition root: one worker manager per run, shared by code cells and expressions. */
export function createDefaultRuntime(
  wf: WorkflowContext,
  environment: PreparedEnvironment,
  events: EventPublisher,
  build: BuildResult,
  signal?: AbortSignal,
  projector?: RunStateProjector,
  triggers?: TriggerRegistry,
  workersOptions?: WorkerManagerOptions & { maxBranches?: number },
): RuntimeSession {
  let workers: WorkerManager;
  const envMaxWorkers = process.env.ORCELL_MAX_WORKERS?.trim();
  const envMaxQueue = process.env.ORCELL_MAX_QUEUE?.trim();
  const envMaxBranches = process.env.ORCELL_MAX_BRANCHES?.trim();
  workers = new WorkerManager(() => createNodeWorker(environment, (output) => {
    publishOutput(events, workers, output);
  }), events, {
    environmentIdentity: environment.resolvedIdentity,
    ...(envMaxWorkers ? { maxWorkers: Number(envMaxWorkers) } : {}),
    ...(envMaxQueue ? { maxQueue: Number(envMaxQueue) } : {}),
    ...workersOptions,
  });
  const expressions = new NodeExpressionEvaluator(environment, build, workers, undefined, signal);
  const registry = new ExecutorRegistry();
  registry.register(new CodeExecutor(environment, build, workers));
  registry.register(new LlmExecutor(expressions));
  const lifecycle = new ContainerLifecycle(events, signal);
  return {
    runtime: new Runtime(
      wf,
      events,
      registry,
      expressions,
      signal,
      projector,
      lifecycle,
      triggers ?? createDefaultTriggerRegistry(),
      systemClock,
      workersOptions?.maxBranches ?? (envMaxBranches ? Number(envMaxBranches) : undefined),
    ),
    workers,
  };
}
