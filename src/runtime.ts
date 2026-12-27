import type { InputValues } from "./runtime/input-output.js";
import { requireRuntimeContext } from "./runtime/runtime-binding.js";

export type { InputValues };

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

export function invoke(id: string, supplied: InputValues = {}): string {
  const binding = requireRunningBinding();
  return binding.scheduler.invoke(id, supplied);
}

export async function wait(taskId: string): Promise<unknown> {
  const binding = requireManageableBinding();
  rejectCurrentTask(taskId, binding.taskId, "wait for");
  return binding.scheduler.wait(taskId);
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
