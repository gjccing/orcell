import { parse } from "acorn";
import type { InputDefinition, OutputDefinition } from "./core-model.js";

const PARSE_OPTIONS = {
  ecmaVersion: "latest",
  sourceType: "module",
  allowAwaitOutsideFunction: true,
  preserveParens: true,
} as const;

const EVALUATOR_HEADER = "async ({ input, nodes }) => (";
const MODULE_PREFIX = "export default ";

export function generateExpressionEvaluator(expression: string): string {
  assertValidExpression(expression);
  return wrapExpression(expression);
}

export function generateInputBindings(
  inputs: readonly InputDefinition[],
): string {
  if (inputs.length === 0) {
    return "[]";
  }

  const entries = inputs.map((input) => {
    const name = JSON.stringify(input.name);
    if (input.expression === undefined) {
      return `  { name: ${name} }`;
    }

    return [
      "  {",
      `    name: ${name},`,
      `    evaluate: ${generateExpressionEvaluator(input.expression)}`,
      "  }",
    ].join("\n");
  });

  return `[\n${entries.join(",\n")}\n]`;
}

export function generateOutputBindings(
  outputs: readonly OutputDefinition[],
): string {
  if (outputs.length === 0) {
    return "[]";
  }

  const entries = outputs.map((output) => {
    const evaluate = generateExpressionEvaluator(output.expression);
    if (output.name === undefined) {
      return ["  {", `    evaluate: ${evaluate}`, "  }"].join("\n");
    }

    return [
      "  {",
      `    name: ${JSON.stringify(output.name)},`,
      `    evaluate: ${evaluate}`,
      "  }",
    ].join("\n");
  });

  return `[\n${entries.join(",\n")}\n]`;
}

function wrapExpression(expression: string): string {
  return [EVALUATOR_HEADER, expression, ")"].join("\n");
}

function assertValidExpression(expression: string): void {
  if (expression.trim() === "") {
    throw new Error("Invalid expression");
  }

  assertGeneratedEvaluator(expression);
}

function assertGeneratedEvaluator(expression: string): void {
  const generated = wrapExpression(expression);
  const source = `${MODULE_PREFIX}${generated};`;
  const expectedStart = MODULE_PREFIX.length + EVALUATOR_HEADER.length - 1;
  const expectedEnd = MODULE_PREFIX.length + generated.length;

  try {
    const program = parse(source, PARSE_OPTIONS);
    const statement = program.body[0];
    if (
      program.body.length !== 1 ||
      statement?.type !== "ExportDefaultDeclaration"
    ) {
      throw new Error("Invalid expression");
    }

    const declaration = statement.declaration;
    if (
      declaration.type !== "ArrowFunctionExpression" ||
      declaration.async !== true ||
      declaration.expression !== true ||
      declaration.body.type !== "ParenthesizedExpression" ||
      declaration.body.start !== expectedStart ||
      declaration.body.end !== expectedEnd
    ) {
      throw new Error("Invalid expression");
    }
  } catch (error) {
    if (error instanceof Error && error.message === "Invalid expression") {
      throw error;
    }
    throw new Error("Invalid expression");
  }
}
