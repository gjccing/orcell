import type { ContextSnapshot } from "../src/runtime/context.js";
import { createContext } from "../src/runtime/context.js";
import type { Evaluator as BindingEvaluator } from "../src/runtime/input-output.js";
import type { Evaluator } from "../src/runtime/expression-evaluator.js";
import { evaluateExpression } from "../src/runtime/expression-evaluator.js";

const context = createContext();
const syncEvaluator: Evaluator = ({ input }: ContextSnapshot) => input.number;
const asyncEvaluator: Evaluator = async ({ nodes }: ContextSnapshot) =>
  nodes.calculate;
const bindingEvaluator: BindingEvaluator = syncEvaluator;

const syncResult: Promise<unknown> = evaluateExpression(context, syncEvaluator);
const asyncResult: Promise<unknown> = evaluateExpression(
  context,
  asyncEvaluator,
);

void bindingEvaluator;
void syncResult;
void asyncResult;

// @ts-expect-error evaluateExpression requires an Evaluator
void evaluateExpression(context, "input.number");
