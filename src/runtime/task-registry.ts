import type { Trace } from "./observability.js";
import type { NodeRegistry } from "./node-registry.js";
import { createTask, type Task, type TaskMode } from "./task.js";

export type TaskRegistry = {
  create(nodeKey: string, mode: TaskMode): Task;
  get(taskId: string): Task | undefined;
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
  const tasksById = new Map<string, Task>();
  const listeners = new Set<() => void>();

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
    create(nodeKey, mode) {
      const node = nodes.getByKey(nodeKey);
      if (node === undefined) {
        throw new Error(`Unknown node key: ${nodeKey}`);
      }

      const task = createTask(ownerInstanceId, node, mode, () => {
        active.delete(task);
        if (failure === undefined && task.getStatus() === "failed") {
          const snapshot = task.snapshot();
          if (snapshot.status === "failed") {
            failure = Object.freeze({ reason: snapshot.error });
          }
        }
        notify();
      }, trace);
      active.add(task);
      tasksById.set(task.taskId, task);
      notify();
      return task;
    },
    get(taskId) {
      return tasksById.get(taskId);
    },
    list() {
      return [...tasksById.values()];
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
