import {
  isRecordedCancellationFailure,
  toCancellationError,
  type CancellationError,
} from "./cancellation.js";
import { cloneIsolated } from "./context.js";
import type { ResourceRegistry } from "./resource-registry.js";
import type { SequentialScheduler } from "./sequential-scheduler.js";
import type { TaskRegistry } from "./task-registry.js";

export type ContainerStatus =
  | "created"
  | "running"
  | "closing"
  | "completed"
  | "failed"
  | "cancelled";

export type ContainerRunOptions = {
  initialize?: () => void | Promise<void>;
  resolveOutput?: () => unknown | Promise<unknown>;
  signal?: AbortSignal;
};

export type ContainerLifecycle = {
  getStatus(): ContainerStatus;
  run(options?: ContainerRunOptions): Promise<unknown>;
  cancel(reason?: unknown): Promise<void>;
};

export function createContainerLifecycle(
  scheduler: SequentialScheduler,
  tasks: TaskRegistry,
  resources: ResourceRegistry,
): ContainerLifecycle {
  let status: ContainerStatus = "created";
  let cancellation: CancellationError | undefined;
  let cancellationWaiters: Array<() => void> = [];
  let terminalWaiters: Array<() => void> = [];
  let disposal: Promise<void> | undefined;

  function isTerminal(): boolean {
    return (
      status === "completed" || status === "failed" || status === "cancelled"
    );
  }

  function notifyCancellation(): void {
    const waiters = cancellationWaiters;
    cancellationWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  function notifyTerminal(): void {
    const waiters = terminalWaiters;
    terminalWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  function waitForCancellation(): Promise<void> {
    if (cancellation !== undefined) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      cancellationWaiters.push(resolve);
    });
  }

  function waitForTerminal(): Promise<void> {
    if (isTerminal()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      terminalWaiters.push(resolve);
    });
  }

  function enterClosing(): void {
    status = "closing";
    scheduler.closeAdmission();
    resources.closeAdmission();
  }

  function requestManagedCancellation(reason: CancellationError): void {
    for (const task of tasks.list()) {
      const current = task.snapshot().status;
      if (current === "pending" || current === "running") {
        task.requestCancellation(reason);
      }
    }
  }

  function beginCancellation(reason?: unknown): void {
    if (isTerminal() || cancellation !== undefined) {
      return;
    }
    cancellation = toCancellationError(reason);
    enterClosing();
    requestManagedCancellation(cancellation);
    disposal = resources.disposeAll();
    notifyCancellation();
  }

  async function drainAfterStop(): Promise<void> {
    await Promise.all([
      drainManagedTasks(tasks),
      disposal ?? resources.disposeAll(),
    ]);
  }

  async function failAfterDisposal(reason: unknown): Promise<never> {
    enterClosing();
    disposal = resources.disposeAll();
    await drainAfterStop();
    status = "failed";
    notifyTerminal();
    throw reason;
  }

  async function finishCancellation(): Promise<never> {
    await drainAfterStop();

    const taskFailure = firstFailedTaskReason(tasks);
    if (taskFailure !== undefined) {
      status = "failed";
      notifyTerminal();
      throw taskFailure.reason;
    }

    const cleanupFailure = resources.getFailure();
    if (cleanupFailure !== undefined) {
      status = "failed";
      notifyTerminal();
      throw cleanupFailure.reason;
    }

    status = "cancelled";
    notifyTerminal();
    throw cancellation;
  }

  return {
    getStatus() {
      return status;
    },
    async cancel(reason) {
      if (status === "created") {
        throw new Error("Cannot cancel a container that has not started");
      }
      if (isTerminal()) {
        return;
      }
      beginCancellation(reason);
      await waitForTerminal();
    },
    async run(options = {}) {
      if (status !== "created") {
        throw new Error("Cannot run a container lifecycle more than once");
      }
      status = "running";

      const signal = options.signal;
      const onAbort = () => {
        beginCancellation(signal?.reason);
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          beginCancellation(signal.reason);
        } else {
          signal.addEventListener("abort", onAbort);
        }
      }

      let primaryFailure: { reason: unknown } | undefined;

      try {
        if (cancellation === undefined) {
          try {
            if (options.initialize !== undefined) {
              await options.initialize();
            }
          } catch (error) {
            if (
              !isRecordedCancellationFailure(error, signal, cancellation)
            ) {
              primaryFailure = { reason: error };
            }
          }

          if (primaryFailure === undefined && cancellation === undefined) {
            try {
              await scheduler.run();
            } catch (error) {
              primaryFailure = { reason: error };
            }
          }
        }

        if (primaryFailure !== undefined) {
          return await failAfterDisposal(primaryFailure.reason);
        }

        if (cancellation !== undefined) {
          return await finishCancellation();
        }

        const knownFailure = await settleManagedWork(
          tasks,
          resources,
          () => {
            enterClosing();
          },
          waitForCancellation,
          () => cancellation !== undefined,
        );
        if (knownFailure !== undefined) {
          return await failAfterDisposal(knownFailure.reason);
        }

        if (cancellation !== undefined) {
          return await finishCancellation();
        }

        let isolated: unknown;
        let output: unknown;
        try {
          output =
            options.resolveOutput === undefined
              ? undefined
              : await options.resolveOutput();
        } catch (error) {
          if (isRecordedCancellationFailure(error, signal, cancellation)) {
            return await finishCancellation();
          }
          disposal = resources.disposeAll();
          await disposal;
          status = "failed";
          notifyTerminal();
          throw error;
        }

        if (cancellation !== undefined) {
          return await finishCancellation();
        }

        try {
          isolated = cloneIsolated(output);
        } catch (error) {
          disposal = resources.disposeAll();
          await disposal;
          status = "failed";
          notifyTerminal();
          throw error;
        }

        if (cancellation !== undefined) {
          return await finishCancellation();
        }

        await (disposal ?? resources.disposeAll());

        if (cancellation !== undefined) {
          return await finishCancellation();
        }

        const disposalFailure = resources.getFailure();
        if (disposalFailure !== undefined) {
          status = "failed";
          notifyTerminal();
          throw disposalFailure.reason;
        }

        status = "completed";
        notifyTerminal();
        return isolated;
      } finally {
        if (signal !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
      }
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
  waitForCancellation: () => Promise<void>,
  isCancelled: () => boolean,
): Promise<{ reason: unknown } | undefined> {
  while (true) {
    if (isCancelled()) {
      return undefined;
    }

    const taskFailure = firstFailedTaskReason(tasks);
    if (taskFailure !== undefined) {
      return taskFailure;
    }

    const cleanupFailure = resources.getFailure();
    if (cleanupFailure !== undefined) {
      return cleanupFailure;
    }

    const resourceChange = resources.waitForChange();
    const cancellationChange = waitForCancellation();
    const active = activeTasks(tasks);

    if (active.length > 0) {
      await Promise.race([
        Promise.all(active.map((task) => task.waitForOutcome())),
        resourceChange,
        cancellationChange,
      ]);
      continue;
    }

    if (resources.hasActiveResources()) {
      await Promise.race([resourceChange, cancellationChange]);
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
