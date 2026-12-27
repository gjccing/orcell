export class CancellationError extends Error {
  readonly reason: unknown;

  constructor(reason?: unknown) {
    super("Cancelled");
    this.name = "CancellationError";
    this.reason = reason;
  }
}

export function toCancellationError(reason?: unknown): CancellationError {
  if (reason instanceof CancellationError) {
    return reason;
  }
  return new CancellationError(reason);
}

export function isCancellationFailure(
  error: unknown,
  signal: AbortSignal,
): boolean {
  if (!signal.aborted) {
    return false;
  }
  if (error === signal.reason) {
    return true;
  }
  return (
    error instanceof Error &&
    error.name === "AbortError" &&
    error.cause === signal.reason
  );
}
