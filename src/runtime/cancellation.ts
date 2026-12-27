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

  let isError = false;
  try {
    isError = error instanceof Error;
  } catch {
    return false;
  }
  if (!isError) {
    return false;
  }

  const failure = error as Error;
  let name: unknown;
  let cause: unknown;
  try {
    name = failure.name;
  } catch {
    return false;
  }
  try {
    cause = failure.cause;
  } catch {
    return false;
  }

  try {
    return name === "AbortError" && cause === signalReason;
  } catch {
    return false;
  }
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
    if (error === cancellation || error === cancellation.reason) {
      return true;
    }
  } catch {
    return false;
  }

  if (signal !== undefined && isCancellationFailure(error, signal)) {
    return true;
  }

  let isError = false;
  try {
    isError = error instanceof Error;
  } catch {
    return false;
  }
  if (!isError) {
    return false;
  }

  const failure = error as Error;
  let name: unknown;
  let cause: unknown;
  try {
    name = failure.name;
  } catch {
    return false;
  }
  try {
    cause = failure.cause;
  } catch {
    return false;
  }

  try {
    return (
      name === "AbortError" &&
      (cause === cancellation || cause === cancellation.reason)
    );
  } catch {
    return false;
  }
}
