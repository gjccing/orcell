/** An executor failure. `retryable` is false when another attempt cannot succeed. */
export class ExecutorError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable = true) {
    super(message);
    this.name = "ExecutorError";
    this.retryable = retryable;
  }
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Output validation failures and ordinary executor errors can be retried. */
export function isRetryable(error: unknown): boolean {
  return !(error instanceof ExecutorError) || error.retryable;
}
