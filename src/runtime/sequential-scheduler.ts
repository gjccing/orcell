import { cloneIsolated, type Context } from "./context.js";
import type { NodeRegistry, RegisteredNode } from "./node-registry.js";
import type { Task } from "./task.js";
import type { TaskRegistry } from "./task-registry.js";

export type SequentialScheduler = {
  run(): Promise<void>;
};

export function createSequentialScheduler(
  context: Context,
  nodes: NodeRegistry,
  tasks: TaskRegistry,
): SequentialScheduler {
  let started = false;

  return {
    async run() {
      if (started) {
        throw new Error("Cannot run a sequential scheduler more than once");
      }
      started = true;

      const schedule = nodes.list();
      for (const node of schedule) {
        await executeNode(context, tasks, node);
      }
    },
  };
}

async function executeNode(
  context: Context,
  tasks: TaskRegistry,
  node: RegisteredNode,
): Promise<void> {
  const task = tasks.create(node.key, "default");
  task.start();

  try {
    const result = await node.execute({});
    const isolated = cloneIsolated(result);
    if (node.id !== undefined) {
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
