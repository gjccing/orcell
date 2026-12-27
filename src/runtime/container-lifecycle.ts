import { cloneIsolated } from "./context.js";
import type { ResourceRegistry } from "./resource-registry.js";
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
  resources: ResourceRegistry,
): ContainerLifecycle {
  let status: ContainerStatus = "created";

  function enterClosing(): void {
    status = "closing";
    scheduler.closeAdmission();
    resources.closeAdmission();
  }

  async function failAfterDisposal(reason: unknown): Promise<never> {
    enterClosing();
    await Promise.all([drainManagedTasks(tasks), resources.disposeAll()]);
    status = "failed";
    throw reason;
  }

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
        return failAfterDisposal(primaryFailure.reason);
      }

      const knownFailure = await settleManagedWork(tasks, resources, () => {
        enterClosing();
      });
      if (knownFailure !== undefined) {
        return failAfterDisposal(knownFailure.reason);
      }

      let isolated: unknown;
      try {
        const output =
          options.resolveOutput === undefined
            ? undefined
            : await options.resolveOutput();
        isolated = cloneIsolated(output);
      } catch (error) {
        await resources.disposeAll();
        status = "failed";
        throw error;
      }

      await resources.disposeAll();

      const disposalFailure = resources.getFailure();
      if (disposalFailure !== undefined) {
        status = "failed";
        throw disposalFailure.reason;
      }

      status = "completed";
      return isolated;
    },
  };
}

function activeTasks(tasks: TaskRegistry) {
  return tasks.list().filter((task) => {
    const current = task.snapshot().status;
    return current === "pending" || current === "running";
  });
}

async function drainManagedTasks(tasks: TaskRegistry): Promise<void> {
  while (true) {
    const active = activeTasks(tasks);
    if (active.length === 0) {
      return;
    }
    await Promise.all(active.map((task) => task.waitForOutcome()));
  }
}

async function settleManagedWork(
  tasks: TaskRegistry,
  resources: ResourceRegistry,
  onIdle: () => void,
): Promise<{ reason: unknown } | undefined> {
  while (true) {
    const taskFailure = firstFailedTaskReason(tasks);
    if (taskFailure !== undefined) {
      return taskFailure;
    }

    const cleanupFailure = resources.getFailure();
    if (cleanupFailure !== undefined) {
      return cleanupFailure;
    }

    const resourceChange = resources.waitForChange();
    const active = activeTasks(tasks);

    if (active.length > 0) {
      await Promise.race([
        Promise.all(active.map((task) => task.waitForOutcome())),
        resourceChange,
      ]);
      continue;
    }

    if (resources.hasActiveResources()) {
      await resourceChange;
      continue;
    }

    onIdle();
    return undefined;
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
