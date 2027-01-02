import type { Trace } from "./observability.js";
import type { NodeRegistry } from "./node-registry.js";
import { createTask, SettledTask, type Task, type TaskMode } from "./task.js";

export type TaskRegistry = {
  create(nodeKey: string, mode: TaskMode, isolateFailure?: boolean): Task;
  get(taskId: string): Task | undefined;
  release(taskId: string): void;
  list(): readonly Task[];
  hasActiveTasks(): boolean;
  listActive(): readonly Task[];
  getFailure(): { readonly reason: unknown } | undefined;
  subscribe(listener: () => void): () => void;
};

export function createTaskRegistry(
  ownerInstanceId: string,
  nodes: NodeRegistry,
  trace?: Trace,
): TaskRegistry {
  const active = new Set<Task>();
  let failure: { readonly reason: unknown } | undefined;
  const tasksById = new Map<string, Task | SettledTask>();
  const listeners = new Set<() => void>();

  function lookup(record: Task | SettledTask): Task {
    return record instanceof SettledTask ? record.get() : record;
  }

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Observer errors must not change task outcomes or stop later listeners.
      }
    }
  }

  return {
    create(nodeKey, mode, isolateFailure = false) {
      const node = nodes.getByKey(nodeKey);
      if (node === undefined) {
        throw new Error(`Unknown node key: ${nodeKey}`);
      }

      const task = createTask(ownerInstanceId, node, mode, record => {
        active.delete(task);
        tasksById.set(task.taskId, record);
        if (!isolateFailure && failure === undefined && task.getStatus() === "failed") {
          const snapshot = task.snapshot();
          if (snapshot.status === "failed") failure = Object.freeze({ reason: snapshot.error });
        }
        notify();
      }, trace);
      active.add(task);
      tasksById.set(task.taskId, task);
      notify();
      return task;
    },
    get(taskId) {
      const record = tasksById.get(taskId);
      return record && lookup(record);
    },
    release(taskId) {
      const record = tasksById.get(taskId);
      if (record === undefined) throw new Error(`Unknown task id: ${taskId}`);
      if (!(record instanceof SettledTask)) throw new Error("Cannot release an active task");
      tasksById.delete(taskId);
    },
    list() {
      return Array.from(tasksById.values(), lookup);
    },
    hasActiveTasks() {
      return active.size > 0;
    },
    listActive() {
      return [...active];
    },
    getFailure() {
      return failure;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
