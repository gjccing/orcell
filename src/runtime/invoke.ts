import { cellReturnPath } from "./path.js";
import {
  CancelledError,
  DEFAULT_STEP_TIMEOUT_MS,
  ExecutorError,
  TimeoutError,
  asError,
  isCancelled,
  isRetryable,
  isTimeout,
  requireTimeoutMs,
  throwIfAborted,
} from "./errors.js";
import { validateStepOutput } from "./output.js";
import type { Executor, InvocationContext } from "./executor.js";
import type { ExecutorRegistry } from "./registry.js";
import type { WorkflowContext } from "./context.js";
import type { Step } from "../core/types.js";
import { cloneRuntimeValue, defineOwn } from "../json.js";
import { replayStateReads } from "./operations.js";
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
  branchId?: string;
  beginInvocationWork?: () => void;
  bindInvocationCandidate?: () => ((ok: boolean) => void) | undefined;
}

interface AttemptDeadline {
  signal: AbortSignal;
  timeoutMs: number;
  timedOut: () => boolean;
  dispose: () => void;
}

function combineSignals(signals: AbortSignal[]): AbortSignal {
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

/** One attempt deadline. Timeout and run cancellation stay distinct abort reasons. */
function startAttemptDeadline(step: Step, runSignal?: AbortSignal): AttemptDeadline {
  const timeoutMs = requireTimeoutMs(step.timeout ?? DEFAULT_STEP_TIMEOUT_MS, `Step '${step.name}' timeout`);
  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timeout.abort(new TimeoutError(`Step '${step.name}' timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const signal = runSignal ? combineSignals([runSignal, timeout.signal]) : timeout.signal;
  return {
    signal,
    timeoutMs,
    timedOut: () => timeout.signal.aborted && !runSignal?.aborted,
    dispose: () => {
      clearTimeout(timer);
    },
  };
}

function attemptFailure(error: unknown, host: InvocationHost, deadline: AttemptDeadline): Error {
  const failure = asError(error);
  if (failure instanceof ExecutorError && !failure.retryable) return failure;
  if (host.signal?.aborted) {
    return isTimeout(host.signal.reason)
      ? (host.signal.reason instanceof Error ? host.signal.reason : new TimeoutError())
      : new CancelledError();
  }
  if (deadline.timedOut() || isTimeout(error)) {
    return error instanceof TimeoutError
      ? error
      : new TimeoutError(failure.message || `Step timed out after ${deadline.timeoutMs}ms`);
  }
  if (isCancelled(error)) return new CancelledError();
  return failure;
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
    const deadline = startAttemptDeadline(step, host.signal);
    const attemptId = newAttemptId();
    const context: InvocationContext = {
      wf: host.wf,
      events: host.events,
      scopes: step.identity.scopes,
      attempt,
      previousError,
      signal: deadline.signal,
      timeoutMs: deadline.timeoutMs,
      nodeId,
      visitId,
      attemptId,
      ...(host.branchId ? { branchId: host.branchId } : {}),
    };
    host.beginInvocationWork?.();
    const onCandidate = host.bindInvocationCandidate?.();
    if (onCandidate) context.onCandidate = onCandidate;
    await host.events.publish({
      type: "attempt-start",
      nodeId,
      visitId,
      attemptId,
      payload: { cell: step.name, attempt },
    });
    let result;
    try {
      try {
        result = await executor.execute(step, context);
        throwIfAborted(host.signal);
        if (deadline.timedOut()) throw new TimeoutError(`Step '${step.name}' timed out after ${deadline.timeoutMs}ms`);
      } catch (error) {
        const failure = attemptFailure(error, host, deadline);
        lastError = failure;
        const cancelled = failure instanceof CancelledError;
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
        if (host.signal?.aborted) {
          throw isTimeout(host.signal.reason)
            ? (host.signal.reason instanceof Error ? host.signal.reason : new TimeoutError())
            : new CancelledError();
        }
        if (deadline.timedOut()) throw new TimeoutError(`Step '${step.name}' timed out after ${deadline.timeoutMs}ms`);
        if (attempt === attempts) break;
        await reportRetry(executor, step, host.events, attempt, lastError, context);
        previousError = lastError;
        continue;
      }
      throwIfAborted(host.signal);
      if (deadline.timedOut()) throw new TimeoutError(`Step '${step.name}' timed out after ${deadline.timeoutMs}ms`);
      const changes = result.changes ?? {};
      if (changes == null || typeof changes !== "object" || Array.isArray(changes)) {
        throw new Error(`Step '${step.name}' committed an invalid state change set`);
      }
      const accepted: Record<string, unknown> = {};
      for (const key of Object.getOwnPropertyNames(changes)) {
        if (typeof key !== "string" || key === "" || key.includes("/")) {
          throw new Error(`Step '${step.name}' committed an invalid state key`);
        }
        defineOwn(accepted, key, cloneRuntimeValue(changes[key], `Step '${step.name}' state '${key}'`));
      }
      host.wf.commit(accepted, step.identity.scopes);
      replayStateReads(host.wf, result.operations, step.identity.scopes);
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
    } finally {
      deadline.dispose();
    }
  }
  throw lastError ?? new Error(`Step '${step.name}' failed`);
}
