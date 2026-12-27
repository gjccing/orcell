import type { StepFunction } from "../src/runtime/function-loader.js";
import type { InputValues } from "../src/runtime/input-output.js";
import type {
  ResourceCleanup as RegistryCleanup,
  ResourceOutcome as RegistryOutcome,
  ResourceRelease as RegistryRelease,
} from "../src/runtime/resource-registry.js";
import {
  bindCallback,
  retain,
  type ResourceCleanup,
  type ResourceOutcome,
  type ResourceRelease,
} from "../src/runtime.js";

const cleanup: ResourceCleanup = async () => {};
const registryCleanup: RegistryCleanup = cleanup;
const release: ResourceRelease = retain(cleanup);
const registryRelease: RegistryRelease = release;
const outcome: Promise<ResourceOutcome> = release();
const registryOutcome: Promise<RegistryOutcome> = outcome;

type Receiver = {
  prefix: string;
};

function readWithThis(this: Receiver, value: number): string {
  return `${this.prefix}:${value}`;
}

const receiver: Receiver = { prefix: "ok" };
const boundWithThis: (this: Receiver, value: number) => string =
  bindCallback(readWithThis);
const boundThisResult: string = boundWithThis.call(receiver, 7);

const boundAsync: (value: number) => Promise<string> = bindCallback(
  async (value: number) => String(value),
);
const boundAsyncResult: Promise<string> = boundAsync(1);

const boundNoThis: () => number = bindCallback(() => 1);
const boundNoThisResult: number = boundNoThis();

const step: StepFunction = (input: InputValues) => input;

void registryCleanup;
void registryRelease;
void registryOutcome;
void boundThisResult;
void boundAsyncResult;
void boundNoThisResult;
void step;

// @ts-expect-error retain requires a cleanup function
retain();

// @ts-expect-error retain cleanup must be a function
retain("cleanup");

// @ts-expect-error bindCallback requires a callback
bindCallback();

// @ts-expect-error bound callback this type is Receiver
boundWithThis.call({ other: true }, 7);

// @ts-expect-error bound callback argument type is number
boundWithThis.call(receiver, "7");

// @ts-expect-error bound callback return type is string
const wrongReturn: number = boundWithThis.call(receiver, 7);
void wrongReturn;

// @ts-expect-error StepFunction still accepts only InputValues
step({}, new AbortController().signal);

// @ts-expect-error public runtime module does not export resource registry internals
export { createResourceRegistry } from "../src/runtime.js";

// @ts-expect-error public runtime module does not export runtime binding internals
export { bindRuntimeCallback } from "../src/runtime.js";
