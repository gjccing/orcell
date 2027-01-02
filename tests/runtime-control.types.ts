import type { StepFunction } from "../src/kernel/function-loader.js";
import type { InputValues as RuntimeInputValues } from "../src/kernel/input-output.js";
import {
  cancel,
  getSignal,
  invoke,
  releaseTask,
  unschedule,
  wait,
  type InputValues,
} from "../src/runtime.js";

const supplied: InputValues = { value: 1 };
const runtimeSupplied: RuntimeInputValues = supplied;
const invoked: string = invoke("prepare");
const invokedWithInput: string = invoke("prepare", supplied);
const waited: Promise<unknown> = wait(invoked);
const cancelled: Promise<void> = cancel(invoked);
const cancelledWithReason: Promise<void> = cancel(invoked, "stop");
const removed: boolean = unschedule("prepare");
const signal: AbortSignal = getSignal();
const step: StepFunction = (input: RuntimeInputValues) => input;

void runtimeSupplied;
void invokedWithInput;
const released: void = releaseTask(invoked);
void released;
// @ts-expect-error releaseTask requires a task id
releaseTask();
// @ts-expect-error task ids are strings
releaseTask(1);
void waited;
void cancelled;
void cancelledWithReason;
void removed;
void signal;
void step;

// @ts-expect-error invoke requires a node id
invoke();

// @ts-expect-error wait requires a task id
wait();

// @ts-expect-error cancel requires a task id
cancel();

// @ts-expect-error unschedule requires a node id
unschedule();

// @ts-expect-error getSignal does not accept arguments
getSignal(signal);

// @ts-expect-error invoke supplied values must be an object
invoke("prepare", 1);

// @ts-expect-error StepFunction still accepts only InputValues
step({}, new AbortController().signal);

// @ts-expect-error public runtime module does not export scheduler internals
export { createSequentialScheduler } from "../src/runtime.js";

// @ts-expect-error public runtime module does not export runtime binding internals
export { requireRuntimeContext } from "../src/runtime.js";

import { settle, type TaskOutcome } from "../src/runtime.js";
const settled: Promise<TaskOutcome> = settle(invoke("prepare", supplied, { failure: "isolated" }));
void settled;
// @ts-expect-error invocation policy is a closed union
invoke("prepare", {}, { failure: "retry" });
