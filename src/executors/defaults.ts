import { CodeExecutor } from "./code.js";
import { LlmExecutor } from "./llm.js";
import { NodeExpressionEvaluator } from "./node-expressions.js";
import { ExecutorRegistry } from "../runtime/registry.js";
import { Runtime } from "../runtime/session.js";
import type { WorkflowContext } from "../runtime/context.js";
import type { RuntimeLogger } from "../runtime/executor.js";
import type { PreparedEnvironment } from "../loaders/environment.js";

/** Composition root: register the executors this CLI run can invoke. */
export function createDefaultRegistry(environment: PreparedEnvironment): ExecutorRegistry {
  const registry = new ExecutorRegistry();
  registry.register(new CodeExecutor(environment));
  registry.register(new LlmExecutor(environment));
  return registry;
}

export function createDefaultRuntime(
  wf: WorkflowContext,
  environment: PreparedEnvironment,
  logger: RuntimeLogger,
): Runtime {
  return new Runtime(wf, logger, createDefaultRegistry(environment), new NodeExpressionEvaluator(environment));
}
