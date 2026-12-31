import { parse, type Expression } from "acorn";
import type { SourceLocation } from "./xml-parse.js";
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
      `    ${bindingEvaluator(input.expression, input.location)}`,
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
    const evaluate = bindingEvaluator(output.expression, output.location);
    if (output.name === undefined) {
      return ["  {", `    ${evaluate}`, "  }"].join("\n");
    }

    return [
      "  {",
      `    name: ${JSON.stringify(output.name)},`,
      `    ${evaluate}`,
      "  }",
    ].join("\n");
  });

  return `[\n${entries.join(",\n")}\n]`;
}

function wrapExpression(expression: string): string {
  return [EVALUATOR_HEADER, expression, ")"].join("\n");
}

// Only narrow a snapshot when every namespace access is statically known.
// Calls, computed keys, whole namespaces and other syntax keep the full view.
function bindingEvaluator(expression: string, location?: SourceLocation): string {
  let body: Expression;
  try {
    body = assertValidExpression(expression);
  } catch (cause) {
    if (!location) throw cause;
    throw new Error(`Invalid expression at ${location.line}:${location.column}`, { cause });
  }
  const keys = { input: new Set<string>(), nodes: new Set<string>() };
  function collect(node: Expression): boolean {
    switch (node.type) {
      case "Literal": return true;
      case "ParenthesizedExpression": return collect(node.expression);
      case "BinaryExpression":
      case "LogicalExpression":
        return node.left.type !== "PrivateIdentifier" && collect(node.left) && collect(node.right);
      case "MemberExpression": {
        if (node.computed || node.property.type !== "Identifier") return false;
        const base = node.object;
        if (base.type === "MemberExpression") return collect(base);
        if (base.type !== "Identifier" || (base.name !== "input" && base.name !== "nodes")) return false;
        keys[base.name].add(node.property.name);
        return true;
      }
      default: return false;
    }
  }
  const selection = collect(body)
    ? `keys: ${JSON.stringify({ input: [...keys.input], nodes: [...keys.nodes] })}, ` : "";
  return `${selection}evaluate: ${wrapExpression(expression)}`;
}

function assertValidExpression(expression: string): Expression {
  if (expression.trim() === "") {
    throw new Error("Invalid expression");
  }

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
    return declaration.body.expression;
  } catch (error) {
    if (error instanceof Error && error.message === "Invalid expression") {
      throw error;
    }
    throw new Error("Invalid expression");
  }
}
