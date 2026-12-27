import type { ContextSnapshot } from "../src/runtime/context.js";
import { createContext } from "../src/runtime/context.js";
import type {
  Evaluator,
  InputBinding,
  InputValues,
  OutputBinding,
} from "../src/runtime/input-output.js";
import {
  bindPreparedInputs,
  bindWorkflowInputs,
  prepareInputs,
  resolveOutputs,
} from "../src/runtime/input-output.js";

const context = createContext();
const supplied: InputValues = { number: 10 };
const evaluate: Evaluator = ({ input }: ContextSnapshot) => input.number;
const inputBinding: InputBinding = { name: "number", evaluate };
const requiredInput: InputBinding = { name: "count" };
const anonymousOutput: OutputBinding = { evaluate };
const namedOutput: OutputBinding = { name: "total", evaluate };

void bindWorkflowInputs(context, [inputBinding, requiredInput], supplied);
void prepareInputs(context, [inputBinding], supplied);
bindPreparedInputs(context, supplied);
void resolveOutputs(context, [anonymousOutput]);
void resolveOutputs(context, [namedOutput]);

// @ts-expect-error InputBinding requires a name
const unnamedInput: InputBinding = { evaluate };

// @ts-expect-error OutputBinding requires evaluate
const outputWithoutEvaluate: OutputBinding = { name: "total" };

void unnamedInput;
void outputWithoutEvaluate;
