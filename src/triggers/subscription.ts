import { CancelledError } from "../runtime/errors.js";
import type { TriggerEvent, TriggerSubscription } from "./types.js";
import { cloneTriggerEvent } from "./types.js";

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof CancelledError) return signal.reason;
  if (signal?.reason instanceof Error && signal.reason.name === "TimeoutError") return signal.reason;
  return new CancelledError();
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

export function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort);
  });
}

export function combineSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

/** Shared subscription helpers: clone events, honor stop, and abort waits. */
export abstract class BaseTriggerSubscription implements TriggerSubscription {
  private stopped = false;
  private disposed = false;
  private readonly closed = new AbortController();

  constructor(protected readonly ownerSignal: AbortSignal) {}

  protected get accepting(): boolean {
    return !this.stopped && !this.disposed && !this.ownerSignal.aborted && !this.closed.signal.aborted;
  }

  protected clone(event: TriggerEvent): TriggerEvent {
    return cloneTriggerEvent(event);
  }

  async next(signal?: AbortSignal): Promise<TriggerEvent | undefined> {
    const cancellation = combineSignals([this.ownerSignal, signal]);
    throwIfAborted(cancellation);
    if (!this.accepting) return undefined;
    const wait = combineSignals([cancellation, this.closed.signal]);
    try {
      const event = await this.pull(wait);
      throwIfAborted(cancellation);
      if (!this.accepting) return event;
      return event;
    } catch (error) {
      if (cancellation?.aborted) throw error;
      if (!this.accepting) return undefined;
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (!this.closed.signal.aborted) this.closed.abort(new CancelledError("Trigger stopped"));
    await this.onStop();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.stop();
    await this.onDispose();
  }

  protected abstract pull(signal: AbortSignal | undefined): Promise<TriggerEvent | undefined>;

  protected async onStop(): Promise<void> {}

  protected async onDispose(): Promise<void> {}
}

export function newTriggerEvent(type: string, payload: unknown, metadata?: Record<string, unknown>): TriggerEvent {
  return cloneTriggerEvent({
    id: crypto.randomUUID(),
    type,
    timestamp: new Date().toISOString(),
    payload,
    ...(metadata ? { metadata } : {}),
  });
}

/** Wait for one queued payload or abort. Used by continuous test providers. */
export function waitForPayload(
  signal: AbortSignal | undefined,
  arm: (resolve: (value: unknown | undefined) => void) => void,
  disarm: () => void,
): Promise<unknown | undefined> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      disarm();
      signal?.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    signal?.addEventListener("abort", onAbort);
    arm((value) => {
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    });
  });
}
