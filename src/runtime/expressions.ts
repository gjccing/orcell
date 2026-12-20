import type { WorkflowContext } from "./context.js";
import type { ExpressionEvaluator } from "./executor.js";

async function resolveExpression(
  expr: string,
  wf: WorkflowContext,
  expressions: ExpressionEvaluator,
  scopes: readonly string[],
): Promise<string> {
  if (!expr || /[\r\n]/.test(expr)) throw new Error(`Expression must be a single line: ${expr}`);
  const value = await expressions.evaluate(expr, wf, scopes);
  if (value === undefined) throw new Error(`Expression returned undefined: ${expr}`);
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Each `{{ }}` is one expression line in the workflow language, the same kind `<goto>` runs. */
export async function interpolatePrompt(
  prompt: string,
  wf: WorkflowContext,
  expressions: ExpressionEvaluator,
  scopes: readonly string[] = [],
): Promise<string> {
  const pattern = /\{\{([\s\S]*?)\}\}/g;
  let result = "";
  let last = 0;
  for (const match of prompt.matchAll(pattern)) {
    const index = match.index ?? 0;
    result += prompt.slice(last, index);
    result += await resolveExpression(match[1].trim(), wf, expressions, scopes);
    last = index + match[0].length;
  }
  return result + prompt.slice(last);
}
