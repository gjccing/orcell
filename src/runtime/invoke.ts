import { cellReturnPath } from "./path.js";
import { CancelledError, asError, isCancelled, isRetryable, throwIfAborted } from "./errors.js";
import { validateStepOutput } from "./output.js";
import type { Executor, InvocationContext } from "./executor.js";
import type { ExecutorRegistry } from "./registry.js";
import type { WorkflowContext } from "./context.js";
import type { Step } from "../core/types.js";
import { loggedScope, newAttemptId, newVisitId, stableNodeId } from "../events/identity.js";
import type { EventPublisher } from "../events/publisher.js";
import type { TerminalStatus } from "../events/types.js";
import type { ActiveVisit } from "./lifecycle.js";

export interface InvocationHost {
  wf: WorkflowContext;
  events: EventPublisher;
  registry: ExecutorRegistry;
  signal?: AbortSignal;
  current?: ActiveVisit;
}

async function defaultRetry(step: Step, events: EventPublisher, attempt: number, error: Error, context: InvocationContext): Promise<void> {
  const message = error.message.slice(0, 300);
  process.stderr.write(`Step '${step.name}' retry ${attempt}: ${message}\n`);
  await events.publish({
    type: "retry",
    nodeId: context.nodeId,
    visitId: context.visitId,
    attemptId: context.attemptId,
    payload: { cell: step.name, attempt, message },
  });
}

async function reportRetry(
  executor: Executor,
  step: Step,
  events: EventPublisher,
  attempt: number,
  error: Error,
  context: InvocationContext,
): Promise<void> {
  if (executor.reportRetry) await executor.reportRetry(step, events, attempt, error, context);
  else await defaultRetry(step, events, attempt, error, context);
}

async function endAttempt(
  host: InvocationHost,
  context: InvocationContext,
  cell: string,
  status: TerminalStatus,
  message?: string,
): Promise<void> {
  await host.events.publish({
    type: "attempt-end",
    nodeId: context.nodeId,
    visitId: context.visitId,
    attemptId: context.attemptId,
    payload: { cell, attempt: context.attempt, status, ...(message ? { message } : {}) },
  });
}

/**
 * One step invocation: resolve executor, run attempts, validate output,
 * then commit state and record the return. Failed attempts leave context unchanged.
 */
export async function invokeStep(step: Step, host: InvocationHost): Promise<unknown> {
  const executor = host.registry.resolve(step.executor);
  executor.validate(step);
  const attempts = (step.retry?.retries ?? 0) + 1;
  const nodeId = host.current?.nodeId ?? stableNodeId(step.identity, step.executor);
  const visitId = host.current?.visitId ?? newVisitId();
  let lastError: Error | undefined;
  let previousError: Error | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    throwIfAborted(host.signal);
    const attemptId = newAttemptId();
    const context: InvocationContext = {
      wf: host.wf,
      events: host.events,
      scopes: step.identity.scopes,
      attempt,
      previousError,
      signal: host.signal,
      nodeId,
      visitId,
      attemptId,
    };
    await host.events.publish({
      type: "attempt-start",
      nodeId,
      visitId,
      attemptId,
      payload: { cell: step.name, attempt },
    });
    let result;
    try {
      result = await executor.execute(step, context);
      throwIfAborted(host.signal);
    } catch (error) {
      const cancelled = host.signal?.aborted || isCancelled(error);
      lastError = cancelled ? new CancelledError() : asError(error);
      await endAttempt(host, context, step.name, cancelled ? "cancelled" : "failed", lastError.message);
      if (cancelled || attempt === attempts || !isRetryable(lastError)) throw lastError;
      await reportRetry(executor, step, host.events, attempt, lastError, context);
      previousError = lastError;
      continue;
    }
    try {
      validateStepOutput(step, result.value);
    } catch (error) {
      lastError = asError(error);
      await endAttempt(host, context, step.name, "failed", lastError.message);
      if (host.signal?.aborted) throw new CancelledError();
      if (attempt === attempts) break;
      await reportRetry(executor, step, host.events, attempt, lastError, context);
      previousError = lastError;
      continue;
    }
    throwIfAborted(host.signal);
    host.wf.commit(result.changes ?? {}, step.identity.scopes);
    await host.events.publish({
      type: "state-committed",
      nodeId,
      visitId,
      attemptId,
      payload: {
        cell: step.name,
        scope: loggedScope(step.identity.scopes),
        changes: result.changes ?? {},
      },
    });
    for (const operation of result.operations ?? []) {
      await host.events.publish({
        type: "context",
        nodeId,
        visitId,
        attemptId,
        payload: { cell: step.name, ...operation },
      });
    }
    const address = cellReturnPath(step.identity.scopes, step.name);
    host.wf.recordReturn(address, result.value);
    await host.events.publish({
      type: "return",
      nodeId,
      visitId,
      attemptId,
      payload: {
        cell: step.name,
        scope: loggedScope(step.identity.scopes),
        value: result.value,
      },
    });
    await endAttempt(host, context, step.name, "succeeded");
    return result.value;
  }
  throw lastError ?? new Error(`Step '${step.name}' failed`);
}
