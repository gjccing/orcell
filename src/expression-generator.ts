import { parse, tokenizer } from "acorn";
import type { InputDefinition, OutputDefinition } from "./core-model.js";

const PARSE_OPTIONS = {
  ecmaVersion: "latest",
  sourceType: "module",
  allowAwaitOutsideFunction: true,
} as const;

const OPENING_DELIMITERS = new Set(["(", "[", "{", "${"]);
const CLOSING_DELIMITERS = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
]);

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
      `    evaluate: ${indentGenerated(generateExpressionEvaluator(input.expression))}`,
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
    const evaluate = indentGenerated(
      generateExpressionEvaluator(output.expression),
    );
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
  return ["async ({ input, nodes }) => (", expression, ")"].join("\n");
}

function indentGenerated(source: string): string {
  return source.replaceAll("\n", "\n    ");
}

function assertValidExpression(expression: string): void {
  if (expression.trim() === "") {
    throw new Error("Invalid expression");
  }

  assertBalancedDelimiters(expression);
  assertGeneratedEvaluator(expression);
}

function assertBalancedDelimiters(expression: string): void {
  const stack: string[] = [];

  try {
    const tokens = tokenizer(expression, PARSE_OPTIONS);
    for (;;) {
      const token = tokens.getToken();
      const label = token.type.label;
      if (label === "eof") {
        break;
      }

      if (OPENING_DELIMITERS.has(label)) {
        stack.push(label);
        continue;
      }

      const opening = CLOSING_DELIMITERS.get(label);
      if (opening === undefined) {
        continue;
      }

      const expected = stack.pop();
      if (expected === undefined) {
        throw new Error("Invalid expression");
      }
      if (opening === "{" && (expected === "{" || expected === "${")) {
        continue;
      }
      if (expected !== opening) {
        throw new Error("Invalid expression");
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message === "Invalid expression") {
      throw error;
    }
    throw new Error("Invalid expression");
  }

  if (stack.length !== 0) {
    throw new Error("Invalid expression");
  }
}

function assertGeneratedEvaluator(expression: string): void {
  const source = `export default ${wrapExpression(expression)};`;

  try {
    const program = parse(source, PARSE_OPTIONS);
    const statement = program.body[0];
    if (
      program.body.length !== 1 ||
      statement?.type !== "ExportDefaultDeclaration" ||
      statement.declaration.type !== "ArrowFunctionExpression" ||
      statement.declaration.async !== true ||
      statement.declaration.expression !== true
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
