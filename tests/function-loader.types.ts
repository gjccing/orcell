import type { InputValues } from "../src/kernel/input-output.js";
import type { StepFunction } from "../src/kernel/function-loader.js";
import {
  loadStepFunction,
  resolveStepFunction,
} from "../src/kernel/function-loader.js";

const syncStep: StepFunction = (input: InputValues) => input.number;
const asyncStep: StepFunction = async (input: InputValues) => input.number;

const resolved: StepFunction = resolveStepFunction({ default: syncStep });
const loaded: Promise<StepFunction> = loadStepFunction(
  new URL("file:///tmp/step.mjs"),
);

void asyncStep;
void resolved;
void loaded;

// @ts-expect-error loadStepFunction requires a URL
void loadStepFunction("./step.mjs");
