import type { NodeRegistry } from "./node-registry.js";
import { createTask, type Task, type TaskMode } from "./task.js";

export type TaskRegistry = {
  create(nodeKey: string, mode: TaskMode): Task;
  get(taskId: string): Task | undefined;
  list(): readonly Task[];
  subscribe(listener: () => void): () => void;
};

export function createTaskRegistry(
  ownerInstanceId: string,
  nodes: NodeRegistry,
): TaskRegistry {
  const tasks: Task[] = [];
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

      const task = createTask(ownerInstanceId, node, mode, notify);
      tasks.push(task);
      tasksById.set(task.taskId, task);
      notify();
      return task;
    },
    get(taskId) {
      return tasksById.get(taskId);
    },
    list() {
      return [...tasks];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
