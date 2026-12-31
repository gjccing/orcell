import type { StepFunction } from "../src/kernel/function-loader.js";
import type { InputValues } from "../src/kernel/input-output.js";
import { executeStep } from "../src/kernel/step-executor.js";

const input: InputValues = { number: 4 };
const syncStep: StepFunction = (values) => values.number;
const asyncStep: StepFunction = async (values) => values.number;

const syncResult: Promise<unknown> = executeStep(syncStep, input);
const asyncResult: Promise<unknown> = executeStep(asyncStep, input);

void syncResult;
void asyncResult;

// @ts-expect-error executeStep requires a StepFunction
void executeStep("step", input);

// @ts-expect-error executeStep requires InputValues
void executeStep(syncStep, 4);
