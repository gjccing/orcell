import { parse, type Expression } from "acorn";

const PARSE_OPTIONS = {
  ecmaVersion: "latest",
  sourceType: "module",
  allowAwaitOutsideFunction: true,
  preserveParens: true,
} as const;

const EVALUATOR_HEADER = "async ({ input, nodes }) => (";
const MODULE_PREFIX = "export default ";

export function wrapExpression(expression: string): string {
  return [EVALUATOR_HEADER, expression, ")"].join("\n");
}

export function assertValidExpression(expression: string): Expression {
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
