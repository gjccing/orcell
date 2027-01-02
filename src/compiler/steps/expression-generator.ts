import type { Expression } from "acorn";
import { bindingLabel } from "../../kernel/data-contract.js";
import { assertValidExpression, wrapExpression } from "../../language/expression.js";
import type { SourceLocation } from "../../language/xml.js";
import type { InputDefinition, OutputDefinition } from "../../language/model.js";

export function generateExpressionEvaluator(expression: string): string {
  assertValidExpression(expression);
  return wrapExpression(expression);
}

type BindingOptions = {
  sourcePath: string;
  contracts?: ReadonlyMap<string, string>;
  foreignEvaluator?: (source: string, origin: string) => string;
};

export function contractKey(binding: InputDefinition | OutputDefinition, sourcePath: string): string {
  const origin = binding.location?.sourcePath;
  return origin && origin !== sourcePath ? JSON.stringify([origin, binding.schema]) : binding.schema!;
}

function contractField(kind: string, binding: InputDefinition | OutputDefinition, options?: BindingOptions) {
  if (binding.schema === undefined) return "";
  const digest = options?.contracts?.get(contractKey(binding, options.sourcePath));
  if (!options || !digest) throw new Error(`Unresolved schema: ${binding.schema}`);
  const label = bindingLabel(binding.location?.sourcePath ?? options.sourcePath, kind, binding);
  const field = kind === "input" ? `label: ${JSON.stringify(label)}, ` : "";
  return `${field}validate: dataContract(schema_${digest}, ${JSON.stringify(label)}), `;
}

export function generateInputBindings(
  inputs: readonly InputDefinition[],
  options?: BindingOptions,
): string {
  if (inputs.length === 0) {
    return "[]";
  }

  const entries = inputs.map((input) => {
    const name = JSON.stringify(input.name);
    const contract = contractField("input", input, options);
    if (input.expression === undefined) {
      return `  { ${contract}name: ${name} }`;
    }

    return [
      "  {",
      `    ${contract}name: ${name},`,
      `    ${bindingEvaluator(input.expression, input.location, options)}`,
      "  }",
    ].join("\n");
  });

  return `[\n${entries.join(",\n")}\n]`;
}

export function generateOutputBindings(
  outputs: readonly OutputDefinition[],
  options?: BindingOptions,
): string {
  if (outputs.length === 0) {
    return "[]";
  }

  const entries = outputs.map((output) => {
    const evaluate = contractField("output", output, options) + bindingEvaluator(output.expression, output.location, options);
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

// Only narrow a snapshot when every namespace access is statically known.
// Calls, computed keys, whole namespaces and other syntax keep the full view.
function bindingEvaluator(expression: string, location?: SourceLocation, options?: BindingOptions): string {
  let body: Expression;
  try {
    body = assertValidExpression(expression);
  } catch (cause) {
    if (!location) throw cause;
    const file = location.sourcePath ? `${location.sourcePath}:` : "";
    throw new Error(`Invalid expression at ${file}${location.line}:${location.column}`, { cause });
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
  let evaluator = wrapExpression(expression);
  const origin = location?.sourcePath;
  if (origin && options?.foreignEvaluator && origin !== options.sourcePath) {
    evaluator = options.foreignEvaluator(evaluator, origin);
  }
  return `${selection}evaluate: ${evaluator}`;
}
