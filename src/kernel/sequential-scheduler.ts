import { executingScopes, isCancellationFailure } from "./cancellation.js";
import { cloneIsolated, type Context } from "./context.js";
import {
  snapshotInputValues,
  type InputValues,
} from "./input-output.js";
import type { NodeRegistry, RegisteredNode } from "./node-registry.js";
import {
  runWithRuntimeContext,
  runWithoutRuntimeContext,
  taskBinding,
  type RuntimeOwner,
} from "./runtime-binding.js";
import type { Task, TaskOutcome } from "./task.js";
import type { TaskRegistry } from "./task-registry.js";

export type InvokeOptions = { readonly failure?: "isolated" | "fail-fast" };

export type SequentialScheduler = {
  run(): Promise<void>;
  invoke(id: string, supplied: InputValues, options?: InvokeOptions): string;
  settle(taskId: string): Promise<TaskOutcome>;
  wait(taskId: string): Promise<unknown>;
  releaseTask(taskId: string): void;
  cancel(taskId: string, reason?: unknown): Promise<void>;
  unschedule(id: string): boolean;
  closeAdmission(): void;
};

export function createSequentialScheduler(
  context: Context,
  nodes: NodeRegistry,
  tasks: TaskRegistry,
  getOwner?: () => RuntimeOwner,
): SequentialScheduler {
  let started = false;
  let admissionClosed = false;
  let pendingDefault: Set<string> | undefined;

  function assertAdmissionOpen(): void {
    if (admissionClosed) {
      throw new Error("Cannot invoke a node after admission is closed");
    }
  }

  function requireTask(taskId: string): Task {
    const task = tasks.get(taskId);
    if (task === undefined) {
      throw new Error(`Unknown task id: ${taskId}`);
    }
    return task;
  }

  function settle(taskId: string): Promise<TaskOutcome> {
    return requireTask(taskId).waitForOutcome();
  }

  return {
    async run() {
      if (started) {
        throw new Error("Cannot run a sequential scheduler more than once");
      }
      started = true;

      const schedule = nodes.list();
      pendingDefault = new Set(schedule.map((node) => node.key));
      if (admissionClosed) {
        pendingDefault.clear();
      }

      try {
        for (const node of schedule) {
          if (admissionClosed || !pendingDefault.has(node.key)) {
            continue;
          }
          pendingDefault.delete(node.key);

          const task = tasks.create(node.key, "default");
          await executeTask(context, task, node, {}, true, getOwner);
        }
      } catch (error) {
        pendingDefault.clear();
        throw error;
      }
    },
    invoke(id, supplied, { failure = "fail-fast" } = {}) {
      if (failure !== "fail-fast" && failure !== "isolated") throw new Error("Unknown invocation failure policy");
      assertAdmissionOpen();
      const node = requireNamedNode(nodes, id);
      const isolatedSupplied = snapshotInputValues(supplied, node.inputLabels);
      assertAdmissionOpen();
      const task = tasks.create(node.key, "explicit", failure === "isolated");
      startManagedExecution(context, task, node, isolatedSupplied, getOwner);
      return task.taskId;
    },
    settle,
    async wait(taskId) {
      const outcome = await settle(taskId);
      if (outcome.status === "failed") {
        throw outcome.error;
      }
      if (outcome.status === "cancelled") {
        throw outcome.reason;
      }
      return outcome.result;
    },
    releaseTask: tasks.release,
    async cancel(taskId, reason) {
      const task = requireTask(taskId);
      task.requestCancellation(reason);
      await task.waitForOutcome();
    },
    unschedule(id) {
      const node = requireNamedNode(nodes, id);
      if (pendingDefault === undefined) {
        return false;
      }
      if (!pendingDefault.has(node.key)) {
        return false;
      }
      pendingDefault.delete(node.key);
      return true;
    },
    closeAdmission() {
      admissionClosed = true;
      pendingDefault?.clear();
    },
  };
}

function requireNamedNode(nodes: NodeRegistry, id: string): RegisteredNode {
  const node = nodes.getById(id);
  if (node === undefined) {
    throw new Error(`Unknown node id: ${id}`);
  }
  return node;
}

function startManagedExecution(
  context: Context,
  task: Task,
  node: RegisteredNode,
  supplied: InputValues,
  getOwner?: () => RuntimeOwner,
): void {
  void Promise.resolve()
    .then(() => executeTask(context, task, node, supplied, false, getOwner))
    .then(
      () => undefined,
      () => undefined,
    );
}

function executeNode(
  task: Task,
  node: RegisteredNode,
  supplied: InputValues,
  getOwner?: () => RuntimeOwner,
): unknown | Promise<unknown> {
  const execute = () => node.execute(supplied, task.signal);
  return getOwner
    ? runWithRuntimeContext(taskBinding(getOwner, task.taskId, task.signal), execute)
    : runWithoutRuntimeContext(execute);
}

async function executeTask(
  context: Context,
  task: Task,
  node: RegisteredNode,
  supplied: InputValues,
  publishDefaultResult: boolean,
  getOwner?: () => RuntimeOwner,
): Promise<void> {
  const pause = !task.signal.aborted && task.backpressure?.();
  if (pause) await pause;
  if (task.getStatus() === "cancelled") {
    return;
  }

  task.start();
  if (node.kind === "scope") executingScopes.set(task.signal, "running");

  try {
    const result = await executeNode(task, node, supplied, getOwner);
    if (task.signal.aborted) {
      finishCancelledTask(task);
      return;
    }

    const isolated = cloneIsolated(result);
    if (task.signal.aborted) {
      finishCancelledTask(task);
      return;
    }

    if (publishDefaultResult && node.id !== undefined) {
      context.setNodeResult(node.id, isolated);
      task.recordCommit?.(node.id);
    }
    if (task.signal.aborted) {
      finishCancelledTask(task);
      return;
    }
    task.complete(isolated);
  } catch (error) {
    if (executingScopes.get(task.signal) !== "failed" && isCancellationFailure(error, task.signal)) {
      finishCancelledTask(task);
      return;
    }
    failRunningTask(task, error);
    throw error;
  } finally {
    if (node.kind === "scope") executingScopes.delete(task.signal);
  }
}

function finishCancelledTask(task: Task): void {
  if (task.getStatus() === "running") {
    if (!task.signal.aborted) {
      task.requestCancellation(task.signal.reason);
    }
    task.finishCancellation();
  }
}

function failRunningTask(task: Task, error: unknown): void {
  if (task.getStatus() === "running") {
    task.fail(error);
  }
}
