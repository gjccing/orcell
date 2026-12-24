import { newBranchId } from "../events/identity.js";
import type { EventPublisher } from "../events/publisher.js";
import type { WorkflowContext } from "./context.js";
import {
  AggregateBranchError,
  CancelledError,
  StateConflictError,
  TimeoutError,
  asError,
  isCancelled,
  isTimeout,
} from "./errors.js";

export const DEFAULT_MAX_BRANCHES = 8;
export const DEFAULT_MAX_BRANCH_QUEUE = 256;

export interface BranchBudgetInspection {
  maxBranches: number;
  active: number;
  queued: number;
  peak: number;
  queueHighWater: number;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Shared runtime budget for active parallel branches. Waiting parents release their slot. */
export class BranchBudget {
  private active = 0;
  private peak = 0;
  private queueHighWater = 0;
  private readonly waiters: Waiter[] = [];
  private closed = false;

  constructor(
    readonly maxBranches = DEFAULT_MAX_BRANCHES,
    readonly maxQueue = DEFAULT_MAX_BRANCH_QUEUE,
  ) {
    if (!Number.isSafeInteger(maxBranches) || maxBranches < 1) {
      throw new Error("maxBranches must be a positive integer");
    }
    if (!Number.isSafeInteger(maxQueue) || maxQueue < 0) {
      throw new Error("maxQueue must be a non-negative integer");
    }
  }

  inspect(): BranchBudgetInspection {
    return {
      maxBranches: this.maxBranches,
      active: this.active,
      queued: this.waiters.length,
      peak: this.peak,
      queueHighWater: this.queueHighWater,
    };
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new CancelledError("Branch scheduler is closed");
    if (signal?.aborted) throw abortOf(signal);
    if (this.active < this.maxBranches) {
      this.active += 1;
      this.peak = Math.max(this.peak, this.active);
      return;
    }
    if (this.waiters.length >= this.maxQueue) {
      throw new Error("Parallel branch queue is full");
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      waiter.onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(abortOf(signal));
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.waiters.push(waiter);
      this.queueHighWater = Math.max(this.queueHighWater, this.waiters.length);
    });
    if (this.closed) throw new CancelledError("Branch scheduler is closed");
    if (signal?.aborted) throw abortOf(signal);
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
  }

  release(): void {
    if (this.active > 0) this.active -= 1;
    this.wake();
  }

  close(): void {
    this.closed = true;
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const waiter of pending) {
      if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.reject(new CancelledError("Branch scheduler is closed"));
    }
  }

  private wake(): void {
    while (this.active < this.maxBranches && this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (!waiter) return;
      if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(abortOf(waiter.signal));
        continue;
      }
      waiter.resolve();
      return;
    }
  }
}

export interface ParallelBranchSpec {
  id: string;
  run: (runtime: unknown) => Promise<{ exitAll?: boolean } | void>;
}

export interface BranchOutcome {
  id: string;
  branchId: string;
  ok: boolean;
  cancelled: boolean;
  exitAll: boolean;
  error?: unknown;
  context?: WorkflowContext;
}

export function detectWriteConflicts(
  branches: ReadonlyArray<{ id: string; writes: ReadonlyMap<string, unknown> }>,
): void {
  const owners = new Map<string, string[]>();
  for (const branch of branches) {
    for (const address of branch.writes.keys()) {
      const list = owners.get(address) ?? [];
      list.push(branch.id);
      owners.set(address, list);
    }
  }
  const addresses = [...owners.keys()];
  for (const address of addresses) {
    const holders = owners.get(address) ?? [];
    if (holders.length > 1) {
      throw new StateConflictError(displayKey(address), holders);
    }
  }
  for (let left = 0; left < addresses.length; left += 1) {
    for (let right = left + 1; right < addresses.length; right += 1) {
      const a = addresses[left]!;
      const b = addresses[right]!;
      if (overlaps(a, b)) {
        const holders = [...new Set([...(owners.get(a) ?? []), ...(owners.get(b) ?? [])])];
        if (holders.length > 1) throw new StateConflictError(displayKey(a), holders);
      }
    }
  }
}

export function mergeWrites(
  parent: WorkflowContext,
  branches: ReadonlyArray<{ context: WorkflowContext }>,
): void {
  for (const branch of branches) parent.applyWrites(branch.context.recordedWrites());
  for (const branch of branches) parent.absorbReturns(branch.context);
  for (const branch of branches) parent.absorbReads(branch.context);
}

export function allRaceFailed(outcomes: readonly BranchOutcome[]): AggregateBranchError {
  return new AggregateBranchError(
    outcomes
      .filter((item) => !item.ok)
      .map((item) => ({ branchId: item.id, message: asError(item.error).message })),
  );
}

export function firstControlError(outcomes: readonly BranchOutcome[]): unknown {
  for (const item of outcomes) {
    if (item.exitAll) return undefined;
    if (isTimeout(item.error) || isCancelled(item.error)) return item.error;
  }
  return undefined;
}

export async function publishBranchStart(
  events: EventPublisher,
  payload: {
    definitionPath: string;
    branchId: string;
    branchKey: string;
    containerExecutionId?: string;
    containerInstanceId?: string;
  },
): Promise<void> {
  await events.publish({ type: "branch-start", payload });
}

export async function publishBranchEnd(
  events: EventPublisher,
  payload: {
    definitionPath: string;
    branchId: string;
    branchKey: string;
    outcome: "succeeded" | "failed" | "cancelled" | "timed-out";
    message?: string;
    containerExecutionId?: string;
    containerInstanceId?: string;
  },
): Promise<void> {
  await events.publish({ type: "branch-end", payload });
}

export function createBranchIdentity(): string {
  return newBranchId();
}

function displayKey(address: string): string {
  const split = address.indexOf("\0");
  if (split === -1) return address;
  const scope = address.slice(0, split);
  const key = address.slice(split + 1);
  return scope ? `${scope}/${key}` : key;
}

function overlaps(left: string, right: string): boolean {
  const a = splitAddress(left);
  const b = splitAddress(right);
  if (a.scope === b.scope) return a.key === b.key;
  return a.scope.startsWith(`${b.scope}/`) || b.scope.startsWith(`${a.scope}/`);
}

function splitAddress(address: string): { scope: string; key: string } {
  const split = address.indexOf("\0");
  if (split === -1) return { scope: "", key: address };
  return { scope: address.slice(0, split), key: address.slice(split + 1) };
}

function abortOf(signal?: AbortSignal): Error {
  if (signal?.aborted && isTimeout(signal.reason)) {
    return signal.reason instanceof Error ? signal.reason : new TimeoutError();
  }
  return new CancelledError();
}
