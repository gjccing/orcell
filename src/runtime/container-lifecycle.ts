import {
  isRecordedCancellationFailure,
  toCancellationError,
  type CancellationError,
} from "./cancellation.js";
import { cloneIsolated } from "./context.js";
import type { ResourceRegistry } from "./resource-registry.js";
import type { SequentialScheduler } from "./sequential-scheduler.js";
import type { Task } from "./task.js";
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

type FailureKind = "execution" | "cleanup";

type FailureRecord = {
  readonly kind: FailureKind;
  readonly reason: unknown;
};

export function createContainerLifecycle(
  scheduler: SequentialScheduler,
  tasks: TaskRegistry,
  resources: ResourceRegistry,
): ContainerLifecycle {
  let status: ContainerStatus = "created";
  let cancellation: CancellationError | undefined;
  let primaryFailure: FailureRecord | undefined;
  let cancellationWaiters: Array<() => void> = [];
  let terminalWaiters: Array<() => void> = [];
  let disposal: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  let pendingWake = false;
  let observing = false;
  let observeAgain = false;
  let unsubscribeTasks: (() => void) | undefined;
  let unsubscribeResources: (() => void) | undefined;
  const seenFailedTasks = new Set<string>();
  let seenCleanupFailure = false;

  function isTerminal(): boolean {
    return (
      status === "completed" || status === "failed" || status === "cancelled"
    );
  }

  function isStopped(): boolean {
    return primaryFailure !== undefined || cancellation !== undefined;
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

  function waitForTerminal(): Promise<void> {
    if (isTerminal()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      terminalWaiters.push(resolve);
    });
  }

  function notifyWake(): void {
    if (wake !== undefined) {
      const resolve = wake;
      wake = undefined;
      pendingWake = false;
      resolve();
      return;
    }
    pendingWake = true;
  }

  function waitForWake(): Promise<void> {
    if (pendingWake) {
      pendingWake = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      wake = resolve;
    });
  }

  function closeAdmissions(): void {
    if (status === "running") {
      status = "closing";
    }
    scheduler.closeAdmission();
    resources.closeAdmission();
  }

  function cancelUnfinishedTasks(): void {
    const reason =
      cancellation ??
      (primaryFailure === undefined
        ? undefined
        : toCancellationError(primaryFailure.reason));
    if (reason === undefined) {
      return;
    }

    for (const task of tasks.list()) {
      const current = task.getStatus();
      if (current === "pending" || current === "running") {
        task.requestCancellation(reason);
      }
    }
  }

  function startDisposal(): void {
    if (disposal === undefined) {
      disposal = resources.disposeAll();
    }
  }

  function beginStop(): void {
    if (isTerminal()) {
      return;
    }
    closeAdmissions();
    cancelUnfinishedTasks();
    startDisposal();
    notifyCancellation();
    notifyWake();
  }

  function recordFailure(kind: FailureKind, reason: unknown): void {
    if (isTerminal()) {
      return;
    }
    if (primaryFailure === undefined) {
      primaryFailure = { kind, reason };
    } else if (primaryFailure.kind === "cleanup" && kind === "execution") {
      primaryFailure = { kind, reason };
    }
    beginStop();
  }

  function beginCancellation(reason?: unknown): void {
    if (isTerminal()) {
      return;
    }
    if (cancellation === undefined) {
      cancellation = toCancellationError(reason);
    }
    beginStop();
  }

  function observeFailures(): void {
    for (const task of tasks.list()) {
      if (task.getStatus() !== "failed" || seenFailedTasks.has(task.taskId)) {
        continue;
      }
      seenFailedTasks.add(task.taskId);
      const snapshot = task.snapshot();
      if (snapshot.status === "failed") {
        recordFailure("execution", snapshot.error);
      }
    }

    if (!seenCleanupFailure) {
      const cleanupFailure = resources.getFailure();
      if (cleanupFailure !== undefined) {
        seenCleanupFailure = true;
        recordFailure("cleanup", cleanupFailure.reason);
      }
    }
  }

  function onRegistryChange(): void {
    notifyWake();
    if (observing) {
      observeAgain = true;
      return;
    }

    observing = true;
    try {
      do {
        observeAgain = false;
        observeFailures();
        if (isStopped()) {
          beginStop();
        }
      } while (observeAgain);
    } finally {
      observing = false;
    }
  }

  function subscribeRegistries(): void {
    unsubscribeTasks = tasks.subscribe(onRegistryChange);
    unsubscribeResources = resources.subscribe(onRegistryChange);
  }

  function unsubscribeRegistries(): void {
    unsubscribeTasks?.();
    unsubscribeResources?.();
    unsubscribeTasks = undefined;
    unsubscribeResources = undefined;
  }

  function commitTerminal(next: "completed" | "failed" | "cancelled"): void {
    if (isTerminal()) {
      return;
    }
    status = next;
    notifyTerminal();
  }

  async function drainManagedTasks(): Promise<void> {
    while (true) {
      const active = activeTasks(tasks);
      if (active.length === 0) {
        return;
      }
      await waitForWake();
    }
  }

  async function waitForStartedSchedule(
    schedule: Promise<void> | undefined,
  ): Promise<void> {
    if (schedule === undefined) {
      return;
    }
    try {
      await schedule;
    } catch {
      // Schedule rejection is recorded as an execution failure.
    }
  }

  async function finishStopped(
    schedule: Promise<void> | undefined,
  ): Promise<never> {
    startDisposal();
    await Promise.all([
      waitForStartedSchedule(schedule),
      drainManagedTasks(),
      disposal ?? Promise.resolve(),
    ]);
    observeFailures();

    if (primaryFailure !== undefined) {
      commitTerminal("failed");
      throw primaryFailure.reason;
    }

    commitTerminal("cancelled");
    throw cancellation;
  }

  async function settleUntilIdleOrStopped(
    scheduleStarted: () => boolean,
    scheduleSettled: () => boolean,
  ): Promise<void> {
    while (true) {
      observeFailures();
      if (isStopped()) {
        return;
      }

      if (scheduleStarted() && !scheduleSettled()) {
        await waitForWake();
        continue;
      }

      if (activeTasks(tasks).length > 0) {
        await waitForWake();
        continue;
      }

      if (resources.hasActiveResources()) {
        await waitForWake();
        continue;
      }

      closeAdmissions();
      return;
    }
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
      subscribeRegistries();
      observeFailures();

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

      let schedule: Promise<void> | undefined;
      let scheduleStarted = false;
      let scheduleSettled = false;

      try {
        if (!isStopped()) {
          try {
            if (options.initialize !== undefined) {
              await options.initialize();
            }
          } catch (error) {
            if (!isRecordedCancellationFailure(error, signal, cancellation)) {
              recordFailure("execution", error);
            }
          }
        }

        if (!isStopped()) {
          scheduleStarted = true;
          schedule = scheduler.run().then(
            () => {
              scheduleSettled = true;
              notifyWake();
            },
            (error) => {
              recordFailure("execution", error);
              scheduleSettled = true;
              notifyWake();
            },
          );
        }

        await settleUntilIdleOrStopped(
          () => scheduleStarted,
          () => scheduleSettled,
        );

        if (isStopped()) {
          return await finishStopped(schedule);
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
            return await finishStopped(schedule);
          }
          recordFailure("execution", error);
          return await finishStopped(schedule);
        }

        observeFailures();
        if (isStopped()) {
          return await finishStopped(schedule);
        }

        try {
          isolated = cloneIsolated(output);
        } catch (error) {
          recordFailure("execution", error);
          return await finishStopped(schedule);
        }

        if (isStopped()) {
          return await finishStopped(schedule);
        }

        startDisposal();
        await (disposal ?? Promise.resolve());
        observeFailures();

        if (isStopped()) {
          return await finishStopped(schedule);
        }

        commitTerminal("completed");
        return isolated;
      } finally {
        unsubscribeRegistries();
        if (signal !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
      }
    },
  };
}

function activeTasks(tasks: TaskRegistry): Task[] {
  return tasks.list().filter((task) => {
    const current = task.getStatus();
    return current === "pending" || current === "running";
  });
}
