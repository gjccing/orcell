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

type Receiver = {
  prefix: string;
};

type OtherReceiver = {
  other: true;
};

function readWithThis(this: Receiver, value: number): string {
  return `${this.prefix}:${value}`;
}

async function readAsyncWithThis(
  this: Receiver,
  value: number,
): Promise<string> {
  return `${this.prefix}:${value}`;
}

const receiver: Receiver = { prefix: "ok" };
const boundWithThis: (this: Receiver, value: number) => string =
  bindRuntimeCallback(readWithThis);
const boundThisResult: string = boundWithThis.call(receiver, 7);

const boundAsyncWithThis: (this: Receiver, value: number) => Promise<string> =
  bindRuntimeCallback(readAsyncWithThis);
const boundAsyncThisResult: Promise<string> = boundAsyncWithThis.call(
  receiver,
  7,
);

const boundSync: (left: number, right: string) => boolean = bindRuntimeCallback(
  (left: number, right: string) => left > 0 && right.length > 0,
);
const boundSyncResult: boolean = boundSync(1, "ok");

const boundAsync: (value: number) => Promise<string> = bindRuntimeCallback(
  async (value: number) => String(value),
);
const boundAsyncResult: Promise<string> = boundAsync(1);

const boundNoThis: () => number = bindRuntimeCallback(() => 1);
const boundNoThisResult: number = boundNoThis();

const step: StepFunction = (input: InputValues) => input;
const stepResult: unknown | Promise<unknown> = step({});

void missing;
void required;
void syncResult;
void asyncResult;
void bound;
void boundThisResult;
void boundAsyncThisResult;
void boundSyncResult;
void boundAsyncResult;
void boundNoThisResult;
void stepResult;

// @ts-expect-error bound callback this type is Receiver
boundWithThis.call({ other: true } satisfies OtherReceiver, 7);

// @ts-expect-error bound callback this type is Receiver
boundAsyncWithThis.call({ other: true } satisfies OtherReceiver, 7);

// @ts-expect-error bound callback argument type is number
boundWithThis.call(receiver, "7");

// @ts-expect-error bound callback return type is string
const wrongThisReturn: number = boundWithThis.call(receiver, 7);
void wrongThisReturn;

// @ts-expect-error bound callback argument type is number
boundSync("1", "ok");

// @ts-expect-error bound callback return type is boolean
const wrongSyncReturn: string = boundSync(1, "ok");
void wrongSyncReturn;

// @ts-expect-error StepFunction still accepts only InputValues
step({}, new AbortController().signal);

// @ts-expect-error RuntimeContext requires a task id
const incomplete: RuntimeContext = owner;
void incomplete;
