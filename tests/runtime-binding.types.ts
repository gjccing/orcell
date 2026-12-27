import type { StepFunction } from "../src/runtime/function-loader.js";
import type { InputValues } from "../src/runtime/input-output.js";
import {
  bindRuntimeCallback,
  getRuntimeContext,
  requireRuntimeContext,
  runWithRuntimeContext,
  type RuntimeContext,
  type RuntimeOwner,
} from "../src/runtime/runtime-binding.js";
import { createWorkflowInstance } from "../src/runtime/container-instance.js";

const workflow = createWorkflowInstance("main.xml");
const owner: RuntimeOwner = {
  instanceId: workflow.instanceId,
  scheduler: workflow.scheduler,
  resources: workflow.resources,
  lifecycle: workflow.lifecycle,
};
const binding: RuntimeContext = {
  ...owner,
  taskId: "task-1",
  signal: new AbortController().signal,
};

const missing: RuntimeContext | undefined = getRuntimeContext();
const required: RuntimeContext = requireRuntimeContext();
const syncResult: string = runWithRuntimeContext(binding, () => "ok");
const asyncResult: Promise<string> = runWithRuntimeContext(binding, async () => "ok");
const bound: (value: number) => string = bindRuntimeCallback((value: number) =>
  String(value),
);

const step: StepFunction = (input: InputValues) => input;
const stepResult: unknown | Promise<unknown> = step({});

void missing;
void required;
void syncResult;
void asyncResult;
void bound;
void stepResult;

// @ts-expect-error StepFunction still accepts only InputValues
step({}, new AbortController().signal);

// @ts-expect-error RuntimeContext requires a task id
const incomplete: RuntimeContext = owner;
void incomplete;
