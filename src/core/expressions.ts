import type { PreparedEnvironment } from "../loaders/environment.js";
import { evaluateExpressionLine } from "../runners/expression.js";
import type { WorkflowContext } from "./context.js";

async function resolveExpression(
  expr: string,
  wf: WorkflowContext,
  environment: PreparedEnvironment,
  scopes: readonly string[],
): Promise<string> {
  if (!expr || /[\r\n]/.test(expr)) throw new Error(`Expression must be a single line: ${expr}`);
  const value = await evaluateExpressionLine(expr, wf, environment, scopes);
  if (value === undefined) throw new Error(`Expression returned undefined: ${expr}`);
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Each `{{ }}` is one expression line in the workflow language, the same kind `<goto>` runs. */
export async function interpolatePrompt(
  prompt: string,
  wf: WorkflowContext,
  environment: PreparedEnvironment,
  scopes: readonly string[] = [],
): Promise<string> {
  if (!environment.execPath) throw new Error("Expression environment has no Node.js binary");
  const pattern = /\{\{([\s\S]*?)\}\}/g;
  let result = "";
  let last = 0;
  for (const match of prompt.matchAll(pattern)) {
    const index = match.index ?? 0;
    result += prompt.slice(last, index);
    result += await resolveExpression(match[1].trim(), wf, environment, scopes);
    last = index + match[0].length;
  }
  return result + prompt.slice(last);
}
