import { NodeExpressionEvaluator } from "../adapters/node/expression.js";
import { CodeExecutor } from "./code.js";
import { LlmExecutor } from "./llm.js";
import { ExecutorRegistry } from "../runtime/registry.js";
import { Runtime } from "../runtime/session.js";
import type { WorkflowContext } from "../runtime/context.js";
import type { RuntimeLogger } from "../runtime/executor.js";
import type { PreparedEnvironment } from "../resources/types.js";

/** Composition root: register the executors this CLI run can invoke. */
export function createDefaultRegistry(environment: PreparedEnvironment): ExecutorRegistry {
  const registry = new ExecutorRegistry();
  const expressions = new NodeExpressionEvaluator(environment);
  registry.register(new CodeExecutor(environment));
  registry.register(new LlmExecutor(expressions));
  return registry;
}

export function createDefaultRuntime(
  wf: WorkflowContext,
  environment: PreparedEnvironment,
  logger: RuntimeLogger,
): Runtime {
  return new Runtime(wf, logger, createDefaultRegistry(environment), new NodeExpressionEvaluator(environment));
}
