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

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function isCancelled(error: unknown): boolean {
  return error instanceof CancelledError || (error instanceof Error && error.name === "AbortError");
}

/** Output validation failures and ordinary executor errors can be retried. Cancellation cannot. */
export function isRetryable(error: unknown): boolean {
  if (isCancelled(error)) return false;
  return !(error instanceof ExecutorError) || error.retryable;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}
