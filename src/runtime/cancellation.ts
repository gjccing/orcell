export class CancellationError extends Error {
  readonly reason: unknown;

  constructor(reason?: unknown) {
    super("Cancelled");
    this.name = "CancellationError";
    this.reason = reason;
  }
}

export function toCancellationError(reason?: unknown): CancellationError {
  try {
    if (reason instanceof CancellationError) {
      return reason;
    }
  } catch {
    // Prototype inspection can throw. Keep the original reason reference.
  }
  return new CancellationError(reason);
}

export function isCancellationFailure(
  error: unknown,
  signal: AbortSignal,
): boolean {
  let aborted = false;
  let signalReason: unknown;
  try {
    aborted = signal.aborted;
    signalReason = signal.reason;
  } catch {
    return false;
  }
  if (!aborted) {
    return false;
  }

  try {
    if (error === signalReason) {
      return true;
    }
  } catch {
    return false;
  }

  return isAbortErrorWithCause(error, signalReason);
}

export function isRecordedCancellationFailure(
  error: unknown,
  signal: AbortSignal | undefined,
  cancellation: CancellationError | undefined,
): boolean {
  if (cancellation === undefined) {
    return false;
  }

  try {
    if (error === cancellation) {
      return true;
    }
  } catch {
    return false;
  }

  if (signal !== undefined && isCancellationFailure(error, signal)) {
    return true;
  }

  return isAbortErrorWithCause(error, cancellation);
}

function isAbortErrorWithCause(error: unknown, cause: unknown): boolean {
  let isError = false;
  try {
    isError = error instanceof Error;
  } catch {
    return false;
  }
  if (!isError) {
    return false;
  }

  try {
    return (error as Error).name === "AbortError" && (error as Error).cause === cause;
  } catch {
    return false;
  }
}
