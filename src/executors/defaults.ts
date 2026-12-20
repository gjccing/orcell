import { NodeExpressionEvaluator } from "../adapters/node/expression.js";
import { createNodeWorker } from "../adapters/node/worker.js";
import type { BuildResult } from "../builder/types.js";
import { CodeExecutor } from "./code.js";
import { LlmExecutor } from "./llm.js";
import { ExecutorRegistry } from "../runtime/registry.js";
import { Runtime } from "../runtime/session.js";
import type { WorkflowContext } from "../runtime/context.js";
import type { RuntimeLogger } from "../runtime/executor.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { WorkerManager } from "../workers/manager.js";

export interface RuntimeSession {
  runtime: Runtime;
  workers: WorkerManager;
}

/** Composition root: one worker manager per run, shared by code cells and expressions. */
export function createDefaultRuntime(
  wf: WorkflowContext,
  environment: PreparedEnvironment,
  logger: RuntimeLogger,
  build: BuildResult,
): RuntimeSession {
  const workers = new WorkerManager(() => createNodeWorker(environment, logger), logger);
  const expressions = new NodeExpressionEvaluator(environment, build, workers);
  const registry = new ExecutorRegistry();
  registry.register(new CodeExecutor(environment, build, workers));
  registry.register(new LlmExecutor(expressions));
  return {
    runtime: new Runtime(wf, logger, registry, expressions),
    workers,
  };
}
