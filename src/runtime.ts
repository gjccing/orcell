import type { InputValues } from "./kernel/input-output.js";
import type {
  ResourceCleanup,
  ResourceOutcome,
  ResourceRelease,
} from "./kernel/resource-registry.js";
import {
  bindRuntimeCallback,
  requireRuntimeContext,
} from "./kernel/runtime-binding.js";
import type { TaskOutcome } from "./kernel/task.js";
import type { InvokeOptions } from "./kernel/sequential-scheduler.js";

export type { InputValues, InvokeOptions, TaskOutcome };
export type { ResourceCleanup, ResourceOutcome, ResourceRelease };

function requireRunningBinding() {
  const binding = requireRuntimeContext();
  if (binding.lifecycle.getStatus() !== "running") {
    throw new Error("Cannot start or unschedule work unless the owner is running");
  }
  return binding;
}

function requireManageableBinding() {
  const binding = requireRuntimeContext();
  const status = binding.lifecycle.getStatus();
  if (status !== "running" && status !== "closing") {
    throw new Error(
      "Cannot wait for or cancel a task unless the owner is running or closing",
    );
  }
  return binding;
}

function rejectCurrentTask(
  taskId: string,
  currentTaskId: string,
  action: string,
): void {
  if (taskId === currentTaskId) {
    throw new Error(`Cannot ${action} the current task`);
  }
}

export function invoke(id: string, supplied: InputValues = {}, options?: InvokeOptions): string {
  const binding = requireRunningBinding();
  return binding.scheduler.invoke(id, supplied, options);
}

export async function wait(taskId: string): Promise<unknown> {
  const binding = requireManageableBinding();
  rejectCurrentTask(taskId, binding.taskId, "wait for");
  return binding.scheduler.wait(taskId);
}

export async function settle(taskId: string): Promise<TaskOutcome> {
  const binding = requireManageableBinding();
  rejectCurrentTask(taskId, binding.taskId, "wait for");
  return binding.scheduler.settle(taskId);
}

export function releaseTask(taskId: string): void {
  const binding = requireManageableBinding();
  rejectCurrentTask(taskId, binding.taskId, "release");
  binding.scheduler.releaseTask(taskId);
}

export async function cancel(taskId: string, reason?: unknown): Promise<void> {
  const binding = requireManageableBinding();
  rejectCurrentTask(taskId, binding.taskId, "cancel");
  return binding.scheduler.cancel(taskId, reason);
}

export function unschedule(id: string): boolean {
  const binding = requireRunningBinding();
  return binding.scheduler.unschedule(id);
}

export function getSignal(): AbortSignal {
  return requireRuntimeContext().signal;
}

function registerCleanup(cleanup: ResourceCleanup, keepsAlive: boolean): ResourceRelease {
  const binding = requireRuntimeContext();
  if (binding.lifecycle.getStatus() !== "running") {
    throw new Error("Cannot register cleanup unless the owner is running");
  }
  if (typeof cleanup !== "function") {
    throw new Error("Resource cleanup must be a function");
  }
  return binding.resources.retain(bindRuntimeCallback(cleanup), keepsAlive);
}

export function retain(cleanup: ResourceCleanup): ResourceRelease {
  return registerCleanup(cleanup, true);
}

export function defer(cleanup: ResourceCleanup): ResourceRelease {
  return registerCleanup(cleanup, false);
}

export function bindCallback<TThis, TArgs extends unknown[], TResult>(
  callback: (this: TThis, ...args: TArgs) => TResult,
): (this: TThis, ...args: TArgs) => TResult {
  requireRuntimeContext();
  return bindRuntimeCallback(callback);
}
