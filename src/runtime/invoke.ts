import { cellReturnPath } from "./path.js";
import { asError, isRetryable } from "./errors.js";
import { validateStepOutput } from "./output.js";
import type { Executor, InvocationContext, RuntimeLogger } from "./executor.js";
import type { ExecutorRegistry } from "./registry.js";
import type { WorkflowContext } from "./context.js";
import type { Step } from "../core/types.js";

export interface InvocationHost {
  wf: WorkflowContext;
  logger: RuntimeLogger;
  registry: ExecutorRegistry;
}

async function defaultRetry(step: Step, logger: RuntimeLogger, attempt: number, error: Error): Promise<void> {
  const message = error.message.slice(0, 300);
  process.stderr.write(`Step '${step.name}' retry ${attempt}: ${message}\n`);
  await logger.write("retry", { cell: step.name, attempt, message });
}

async function reportRetry(
  executor: Executor,
  step: Step,
  logger: RuntimeLogger,
  attempt: number,
  error: Error,
): Promise<void> {
  if (executor.reportRetry) await executor.reportRetry(step, logger, attempt, error);
  else await defaultRetry(step, logger, attempt, error);
}

/**
 * One step invocation: resolve executor, run attempts, validate output,
 * then commit state and record the return. Failed attempts leave context unchanged.
 */
export async function invokeStep(step: Step, host: InvocationHost): Promise<unknown> {
  const executor = host.registry.resolve(step.executor);
  executor.validate(step);
  const attempts = (step.retry?.retries ?? 0) + 1;
  let lastError: Error | undefined;
  let previousError: Error | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const context: InvocationContext = {
      wf: host.wf,
      logger: host.logger,
      scopes: step.identity.scopes,
      attempt,
      previousError,
    };
    let result;
    try {
      result = await executor.execute(step, context);
    } catch (error) {
      lastError = asError(error);
      if (attempt === attempts || !isRetryable(lastError)) throw lastError;
      await reportRetry(executor, step, host.logger, attempt, lastError);
      previousError = lastError;
      continue;
    }
    try {
      validateStepOutput(step, result.value);
    } catch (error) {
      lastError = asError(error);
      if (attempt === attempts) break;
      await reportRetry(executor, step, host.logger, attempt, lastError);
      previousError = lastError;
      continue;
    }
    host.wf.commit(result.changes ?? {}, step.identity.scopes);
    for (const operation of result.operations ?? []) {
      await host.logger.write("context", { cell: step.name, ...operation });
    }
    const address = cellReturnPath(step.identity.scopes, step.name);
    host.wf.recordReturn(address, result.value);
    await host.logger.write("return", {
      cell: step.name,
      scope: step.identity.scopes.length ? `/${step.identity.scopes.join("/")}` : "/",
      value: result.value,
    });
    return result.value;
  }
  throw lastError ?? new Error(`Step '${step.name}' failed`);
}
