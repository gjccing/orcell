/** An executor failure. `retryable` is false when another attempt cannot succeed. */
export class ExecutorError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable = true) {
    super(message);
    this.name = "ExecutorError";
    this.retryable = retryable;
  }
}

/** Run cancellation. It is not retried and does not commit context changes. */
export class CancelledError extends ExecutorError {
  constructor(message = "Run cancelled") {
    super(message, false);
    this.name = "CancelledError";
  }
}

/** Admission stopped for this activation. Pending trigger waits end without cancelling the run. */
export class AdmissionStopError extends Error {
  constructor() {
    super("Admission stopped");
    this.name = "AdmissionStopError";
  }
}

/** One attempt exceeded its deadline. It can be retried and does not commit context changes. */
export class TimeoutError extends ExecutorError {
  constructor(message = "Step timed out") {
    super(message, true);
    this.name = "TimeoutError";
  }
}

/** Concurrent writers touched the same state key. No partial commit is applied. */
export class StateConflictError extends Error {
  readonly key: string;
  readonly branches: readonly string[];

  constructor(key: string, branches: readonly string[]) {
    super(`State conflict on '${key}' between ${branches.join(", ")}`);
    this.name = "StateConflictError";
    this.key = key;
    this.branches = [...branches];
  }
}

/** Aggregate failure when every race branch fails. Errors follow declaration order. */
export class AggregateBranchError extends Error {
  readonly failures: readonly { branchId: string; message: string }[];

  constructor(failures: readonly { branchId: string; message: string }[]) {
    super(`All parallel branches failed: ${failures.map((item) => `${item.branchId}: ${item.message}`).join("; ")}`);
    this.name = "AggregateBranchError";
    this.failures = failures.map((item) => ({ ...item }));
  }
}

/** An illegal runtime API call. It does not change activation outcome or admission state. */
export class LifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LifecycleError";
  }
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function isCancelled(error: unknown): boolean {
  return error instanceof CancelledError || (error instanceof Error && error.name === "AbortError");
}

export function isAdmissionStop(error: unknown): boolean {
  return error instanceof AdmissionStopError || (error instanceof Error && error.name === "AdmissionStopError");
}

export function isTimeout(error: unknown): boolean {
  return error instanceof TimeoutError || (error instanceof Error && error.name === "TimeoutError");
}

export function isLifecycleError(error: unknown): boolean {
  return error instanceof LifecycleError || (error instanceof Error && error.name === "LifecycleError");
}

export function isStateConflict(error: unknown): boolean {
  return error instanceof StateConflictError || (error instanceof Error && error.name === "StateConflictError");
}

export function isTimeoutReason(reason: unknown): boolean {
  return isTimeout(reason);
}

/** Output validation failures, timeouts, and ordinary executor errors can be retried. Cancellation cannot. */
export function isRetryable(error: unknown): boolean {
  if (isCancelled(error)) return false;
  if (isTimeout(error)) return true;
  return !(error instanceof ExecutorError) || error.retryable;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (isTimeoutReason(signal.reason)) {
    throw signal.reason instanceof TimeoutError ? signal.reason : new TimeoutError(String(signal.reason ?? "Step timed out"));
  }
  throw new CancelledError();
}

export function abortError(signal?: AbortSignal, fallback = "Run cancelled"): Error {
  if (signal?.aborted && isTimeoutReason(signal.reason)) {
    return signal.reason instanceof TimeoutError ? signal.reason : new TimeoutError(String(signal.reason ?? fallback));
  }
  return new CancelledError(fallback === "Run cancelled" ? undefined : fallback);
}

export const DEFAULT_STEP_TIMEOUT_MS = 120_000;

/** Node.js timers accept delays only through this many milliseconds. */
export const MAX_STEP_TIMEOUT_MS = 2_147_483_647;

/** Reject a timeout that would make Node.js schedule the wrong delay. */
export function requireTimeoutMs(value: number, label = "timeout"): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_STEP_TIMEOUT_MS) {
    throw new ExecutorError(`${label} must be an integer from 1 through ${MAX_STEP_TIMEOUT_MS}`, false);
  }
  return value;
}
