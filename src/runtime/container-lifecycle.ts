import { cloneIsolated } from "./context.js";
import type { SequentialScheduler } from "./sequential-scheduler.js";
import type { TaskRegistry } from "./task-registry.js";

export type ContainerStatus =
  | "created"
  | "running"
  | "closing"
  | "completed"
  | "failed";

export type ContainerRunOptions = {
  initialize?: () => void | Promise<void>;
  resolveOutput?: () => unknown | Promise<unknown>;
};

export type ContainerLifecycle = {
  getStatus(): ContainerStatus;
  run(options?: ContainerRunOptions): Promise<unknown>;
};

export function createContainerLifecycle(
  scheduler: SequentialScheduler,
  tasks: TaskRegistry,
): ContainerLifecycle {
  let status: ContainerStatus = "created";

  return {
    getStatus() {
      return status;
    },
    async run(options = {}) {
      if (status !== "created") {
        throw new Error("Cannot run a container lifecycle more than once");
      }
      status = "running";

      let primaryFailure: { reason: unknown } | undefined;

      try {
        if (options.initialize !== undefined) {
          await options.initialize();
        }
        await scheduler.run();
      } catch (error) {
        primaryFailure = { reason: error };
      }

      if (primaryFailure !== undefined) {
        status = "closing";
        scheduler.closeAdmission();
        await drainManagedTasks(tasks);
        status = "failed";
        throw primaryFailure.reason;
      }

      await drainManagedTasks(tasks, () => {
        status = "closing";
        scheduler.closeAdmission();
      });

      const taskFailure = firstFailedTaskReason(tasks);
      if (taskFailure !== undefined) {
        status = "failed";
        throw taskFailure.reason;
      }

      try {
        const output =
          options.resolveOutput === undefined
            ? undefined
            : await options.resolveOutput();
        const isolated = cloneIsolated(output);
        status = "completed";
        return isolated;
      } catch (error) {
        status = "failed";
        throw error;
      }
    },
  };
}

async function drainManagedTasks(
  tasks: TaskRegistry,
  onIdle?: () => void,
): Promise<void> {
  while (true) {
    const active = tasks.list().filter((task) => {
      const current = task.snapshot().status;
      return current === "pending" || current === "running";
    });

    if (active.length === 0) {
      onIdle?.();
      return;
    }

    await Promise.all(active.map((task) => task.waitForOutcome()));
  }
}

function firstFailedTaskReason(
  tasks: TaskRegistry,
): { reason: unknown } | undefined {
  for (const task of tasks.list()) {
    const snapshot = task.snapshot();
    if (snapshot.status === "failed") {
      return { reason: snapshot.error };
    }
  }
  return undefined;
}
