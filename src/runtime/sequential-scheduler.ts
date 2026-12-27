import { cloneIsolated, type Context } from "./context.js";
import {
  snapshotInputValues,
  type InputValues,
} from "./input-output.js";
import type { NodeRegistry, RegisteredNode } from "./node-registry.js";
import type { Task } from "./task.js";
import type { TaskRegistry } from "./task-registry.js";

export type SequentialScheduler = {
  run(): Promise<void>;
  invoke(id: string, supplied: InputValues): string;
  wait(taskId: string): Promise<unknown>;
  unschedule(id: string): boolean;
  closeAdmission(): void;
};

export function createSequentialScheduler(
  context: Context,
  nodes: NodeRegistry,
  tasks: TaskRegistry,
): SequentialScheduler {
  let started = false;
  let admissionClosed = false;
  let pendingDefault: Set<string> | undefined;

  function assertAdmissionOpen(): void {
    if (admissionClosed) {
      throw new Error("Cannot invoke a node after admission is closed");
    }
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
          await executeTask(context, task, node, {}, true);
        }
      } catch (error) {
        pendingDefault.clear();
        throw error;
      }
    },
    invoke(id, supplied) {
      assertAdmissionOpen();
      const node = requireNamedNode(nodes, id);
      const isolatedSupplied = snapshotInputValues(supplied);
      assertAdmissionOpen();
      const task = tasks.create(node.key, "explicit");
      startManagedExecution(context, task, node, isolatedSupplied);
      return task.taskId;
    },
    async wait(taskId) {
      const task = tasks.get(taskId);
      if (task === undefined) {
        throw new Error(`Unknown task id: ${taskId}`);
      }

      const outcome = await task.waitForOutcome();
      if (outcome.status === "failed") {
        throw outcome.error;
      }
      return outcome.result;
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
): void {
  void Promise.resolve()
    .then(() => executeTask(context, task, node, supplied, false))
    .then(
      () => undefined,
      () => undefined,
    );
}

async function executeTask(
  context: Context,
  task: Task,
  node: RegisteredNode,
  supplied: InputValues,
  publishDefaultResult: boolean,
): Promise<void> {
  task.start();

  try {
    const result = await node.execute(supplied);
    const isolated = cloneIsolated(result);
    if (publishDefaultResult && node.id !== undefined) {
      context.setNodeResult(node.id, isolated);
    }
    task.complete(isolated);
  } catch (error) {
    failRunningTask(task, error);
    throw error;
  }
}

function failRunningTask(task: Task, error: unknown): void {
  if (task.snapshot().status === "running") {
    task.fail(error);
  }
}
