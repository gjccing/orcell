import {
  CancellationError,
  toCancellationError,
} from "../src/kernel/cancellation.js";
import type { ContainerLifecycle } from "../src/kernel/container-lifecycle.js";
import { createWorkflowInstance } from "../src/kernel/container-instance.js";
import type { SequentialScheduler } from "../src/kernel/sequential-scheduler.js";
import type { Task, TaskOutcome, TaskStatus } from "../src/kernel/task.js";

const error: CancellationError = new CancellationError("stop");
const reused: CancellationError = toCancellationError(error);
const created: CancellationError = toCancellationError("stop");
const reason: unknown = error.reason;

const workflow = createWorkflowInstance("main.xml");
const lifecycle: ContainerLifecycle = workflow.lifecycle;
const scheduler: SequentialScheduler = workflow.scheduler;
const status: TaskStatus = "cancelled";
const outcome: TaskOutcome = { status: "cancelled", reason: error };
const cancelled: Promise<void> = lifecycle.cancel(error);
const taskCancel: Promise<void> = scheduler.cancel("task-1", error);

void reused;
void created;
void reason;
void status;
void outcome;
void cancelled;
void taskCancel;

declare const task: Task;
const signal: AbortSignal = task.signal;
void signal;

// @ts-expect-error CancellationError.reason is readonly
error.reason = "changed";
