import type { NodeRegistry } from "./node-registry.js";
import { createTask, type Task, type TaskMode } from "./task.js";

export type TaskRegistry = {
  create(nodeKey: string, mode: TaskMode): Task;
  get(taskId: string): Task | undefined;
  list(): readonly Task[];
};

export function createTaskRegistry(
  ownerInstanceId: string,
  nodes: NodeRegistry,
): TaskRegistry {
  const tasks: Task[] = [];
  const tasksById = new Map<string, Task>();

  return {
    create(nodeKey, mode) {
      const node = nodes.getByKey(nodeKey);
      if (node === undefined) {
        throw new Error(`Unknown node key: ${nodeKey}`);
      }

      const task = createTask(ownerInstanceId, node, mode);
      tasks.push(task);
      tasksById.set(task.taskId, task);
      return task;
    },
    get(taskId) {
      return tasksById.get(taskId);
    },
    list() {
      return [...tasks];
    },
  };
}
