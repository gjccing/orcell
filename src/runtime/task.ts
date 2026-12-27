import { randomUUID } from "node:crypto";
import { cloneIsolated } from "./context.js";
import type { RegisteredNode } from "./node-registry.js";

export type TaskMode = "default" | "explicit";

export type TaskStatus = "pending" | "running" | "completed" | "failed";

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
    };

export type TaskSnapshot = TaskIdentity &
  (
    | { readonly status: "pending" }
    | { readonly status: "running" }
    | TaskOutcome
  );

export type Task = {
  readonly taskId: string;

  snapshot(): TaskSnapshot;

  start(): void;
  complete(result: unknown): void;
  fail(error: unknown): void;

  waitForOutcome(): Promise<TaskOutcome>;
};

export function createTask(
  ownerInstanceId: string,
  node: RegisteredNode,
  mode: TaskMode,
): Task {
  const identity = createIdentity(ownerInstanceId, node, mode);
  let status: TaskStatus = "pending";
  let result: unknown;
  let error: unknown;
  let isolating = false;
  const waiters: Array<(outcome: TaskOutcome) => void> = [];

  function assertNotIsolating(action: string): void {
    if (isolating) {
      throw new Error(`Cannot ${action} a task during result isolation`);
    }
  }

  return {
    taskId: identity.taskId,
    snapshot() {
      return createSnapshot(identity, status, result, error);
    },
    start() {
      assertNotIsolating("start");
      assertStatus(status, "pending", "start");
      status = "running";
    },
    complete(nextResult) {
      assertNotIsolating("complete");
      assertStatus(status, "running", "complete");
      isolating = true;
      try {
        const isolated = cloneIsolated(nextResult);
        result = isolated;
        status = "completed";
        settleWaiters(waiters, createOutcome(status, result, error));
      } finally {
        isolating = false;
      }
    },
    fail(nextError) {
      assertNotIsolating("fail");
      assertStatus(status, "running", "fail");
      error = nextError;
      status = "failed";
      settleWaiters(waiters, createOutcome(status, result, error));
    },
    waitForOutcome() {
      if (status === "completed" || status === "failed") {
        return Promise.resolve(cloneOutcome(createOutcome(status, result, error)));
      }

      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
  };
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

  return {
    ...identity,
    status,
  };
}

function createOutcome(
  status: TaskStatus,
  result: unknown,
  error: unknown,
): TaskOutcome {
  if (status === "completed") {
    return {
      status,
      result,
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
