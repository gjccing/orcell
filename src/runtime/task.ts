import type { Trace } from "./observability.js";
import { randomUUID } from "node:crypto";
import { toCancellationError, type CancellationError } from "./cancellation.js";
import { cloneIsolated } from "./context.js";
import type { RegisteredNode } from "./node-registry.js";

export type TaskMode = "default" | "explicit";

export type TaskStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskIdentity = {
  readonly taskId: string;
  readonly ownerInstanceId: string;
  readonly nodeKey: string;
  readonly nodeId?: string;
  readonly nodeKind: "step" | "scope";
  readonly mode: TaskMode;
};

export type TaskOutcome =
  | {
      readonly status: "completed";
      readonly result: unknown;
    }
  | {
      readonly status: "failed";
      readonly error: unknown;
    }
  | {
      readonly status: "cancelled";
      readonly reason: CancellationError;
    };

export type TaskSnapshot = TaskIdentity &
  (
    | { readonly status: "pending" }
    | { readonly status: "running" }
    | TaskOutcome
  );

export type Task = {
  readonly taskId: string;
  readonly signal: AbortSignal;

  getStatus(): TaskStatus;
  snapshot(): TaskSnapshot;

  backpressure?(): Promise<void> | undefined;
  recordCommit?(nodeId: string): void;
  start(): void;
  complete(result: unknown): void;
  fail(error: unknown): void;
  requestCancellation(reason?: unknown): void;
  finishCancellation(): void;

  waitForOutcome(): Promise<TaskOutcome>;
};

export function createTask(
  ownerInstanceId: string,
  node: RegisteredNode,
  mode: TaskMode,
  onTerminal?: (record: SettledTask) => void,
  trace?: Trace,
): Task {
  const identity = createIdentity(ownerInstanceId, node, mode);
  const controller = new AbortController();
  const observation = trace?.task(identity, controller.signal);
  let status: TaskStatus = "pending";
  let result: unknown;
  let error: unknown;
  let cancellation: CancellationError | undefined;
  let isolating = false;
  const waiters: Array<(outcome: TaskOutcome) => void> = [];

  function assertNotIsolating(action: string): void {
    if (isolating) {
      throw new Error(`Cannot ${action} a task during result isolation`);
    }
  }

  function settle(): void {
    const outcome = createOutcome(status, result, error, cancellation);
    settleWaiters(waiters, outcome);
    observation?.settle(outcome);
    onTerminal?.(new SettledTask(task, identity, outcome, cancellation));
  }

  const task: Task = {
    taskId: identity.taskId,
    signal: controller.signal,
    ...(trace && { backpressure: trace.backpressure }),
    ...(observation && { recordCommit: observation.committed }),
    getStatus() {
      return status;
    },
    snapshot() {
      return createSnapshot(identity, status, result, error, cancellation);
    },
    start() {
      assertNotIsolating("start");
      assertStatus(status, "pending", "start");
      status = "running";
      observation?.start();
    },
    complete(nextResult) {
      assertNotIsolating("complete");
      assertStatus(status, "running", "complete");
      isolating = true;
      try {
        const isolated = cloneIsolated(nextResult);
        if (cancellation !== undefined) {
          status = "cancelled";
          settle();
          return;
        }
        result = isolated;
        status = "completed";
        settle();
      } finally {
        isolating = false;
      }
    },
    fail(nextError) {
      assertNotIsolating("fail");
      assertStatus(status, "running", "fail");
      error = nextError;
      status = "failed";
      settle();
    },
    requestCancellation(reason) {
      if (
        status === "completed" ||
        status === "failed" ||
        status === "cancelled"
      ) {
        return;
      }
      if (cancellation !== undefined) {
        return;
      }

      cancellation = toCancellationError(reason);
      trace?.unblock();
      if (status === "pending") {
        status = "cancelled";
        settle();
      }
      controller.abort(cancellation);
    },
    finishCancellation() {
      assertNotIsolating("finish cancellation of");
      assertStatus(status, "running", "finish cancellation of");
      if (cancellation === undefined) {
        throw new Error("Cannot finish cancellation of a task that was not cancelled");
      }
      status = "cancelled";
      settle();
    },
    waitForOutcome() {
      if (
        status === "completed" ||
        status === "failed" ||
        status === "cancelled"
      ) {
        return Promise.resolve(
          cloneOutcome(createOutcome(status, result, error, cancellation)),
        );
      }

      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
  };
  return task;
}

// Only the outcome and identity must survive for repeated waits. Keep the
// original task and signal observable while a caller still holds either.
export class SettledTask {
  private task: WeakRef<Task>;
  private signal: WeakRef<AbortSignal>;

  constructor(
    task: Task,
    private readonly identity: TaskIdentity,
    private readonly outcome: TaskOutcome,
    private readonly abortReason?: CancellationError,
  ) {
    this.task = new WeakRef(task);
    this.signal = new WeakRef(task.signal);
  }

  get(): Task {
    const original = this.task.deref();
    if (original) return original;
    const { identity, outcome, abortReason } = this;
    const signal = this.signal.deref() ?? (abortReason === undefined
      ? new AbortController().signal : AbortSignal.abort(abortReason));
    this.signal = new WeakRef(signal);
    const view: Task = {
      taskId: identity.taskId,
      signal,
      getStatus: () => outcome.status,
      snapshot: () => ({ ...identity, ...cloneOutcome(outcome) }),
      waitForOutcome: () => Promise.resolve(cloneOutcome(outcome)),
      requestCancellation() {},
      start: () => assertStatus(outcome.status, "pending", "start"),
      complete: () => assertStatus(outcome.status, "running", "complete"),
      fail: () => assertStatus(outcome.status, "running", "fail"),
      finishCancellation: () => assertStatus(outcome.status, "running", "finish cancellation of"),
    };
    this.task = new WeakRef(view);
    return view;
  }
}

function createIdentity(
  ownerInstanceId: string,
  node: RegisteredNode,
  mode: TaskMode,
): TaskIdentity {
  if (node.id === undefined) {
    return {
      taskId: randomUUID(),
      ownerInstanceId,
      nodeKey: node.key,
      nodeKind: node.kind,
      mode,
    };
  }

  return {
    taskId: randomUUID(),
    ownerInstanceId,
    nodeKey: node.key,
    nodeId: node.id,
    nodeKind: node.kind,
    mode,
  };
}

function createSnapshot(
  identity: TaskIdentity,
  status: TaskStatus,
  result: unknown,
  error: unknown,
  cancellation: CancellationError | undefined,
): TaskSnapshot {
  if (status === "completed") {
    return {
      ...identity,
      status,
      result: cloneIsolated(result),
    };
  }

  if (status === "failed") {
    return {
      ...identity,
      status,
      error,
    };
  }

  if (status === "cancelled") {
    return {
      ...identity,
      status,
      reason: cancellation as CancellationError,
    };
  }

  return {
    ...identity,
    status,
  };
}

function createOutcome(
  status: TaskStatus,
  result: unknown,
  error: unknown,
  cancellation: CancellationError | undefined,
): TaskOutcome {
  if (status === "completed") {
    return {
      status,
      result,
    };
  }

  if (status === "cancelled") {
    return {
      status,
      reason: cancellation as CancellationError,
    };
  }

  return {
    status: "failed",
    error,
  };
}

function cloneOutcome(outcome: TaskOutcome): TaskOutcome {
  if (outcome.status === "completed") {
    return {
      status: "completed",
      result: cloneIsolated(outcome.result),
    };
  }

  if (outcome.status === "cancelled") {
    return {
      status: "cancelled",
      reason: outcome.reason,
    };
  }

  return {
    status: "failed",
    error: outcome.error,
  };
}

function settleWaiters(
  waiters: Array<(outcome: TaskOutcome) => void>,
  outcome: TaskOutcome,
): void {
  const pending = waiters.splice(0, waiters.length);
  for (const resolve of pending) {
    resolve(cloneOutcome(outcome));
  }
}

function assertStatus(
  status: TaskStatus,
  expected: TaskStatus,
  action: string,
): void {
  if (status !== expected) {
    throw new Error(`Cannot ${action} a ${status} task`);
  }
}
