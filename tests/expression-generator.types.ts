import type { InputDefinition, OutputDefinition } from "../src/language/model.js";
import {
  generateExpressionEvaluator,
  generateInputBindings,
  generateOutputBindings,
} from "../src/compiler/steps/expression-generator.js";

const inputs: readonly InputDefinition[] = [
  { name: "count", expression: "input.count + 1" },
  { name: "required" },
];
const outputs: readonly OutputDefinition[] = [
  { name: "result", expression: "nodes.calculate" },
  { expression: "nodes.calculate" },
];

const evaluatorSource: string = generateExpressionEvaluator("input.count + 1");
const inputSource: string = generateInputBindings(inputs);
const outputSource: string = generateOutputBindings(outputs);
const emptyInputs: string = generateInputBindings([]);
const emptyOutputs: string = generateOutputBindings([]);

void evaluatorSource;
void inputSource;
void outputSource;
void emptyInputs;
void emptyOutputs;

// @ts-expect-error generateExpressionEvaluator requires a string
generateExpressionEvaluator(1);

// @ts-expect-error generateInputBindings requires InputDefinition[]
generateInputBindings([{ evaluate: "10" }]);

// @ts-expect-error generateOutputBindings requires OutputDefinition[]
generateOutputBindings([{ name: "result" }]);
