import type { WorkflowContext } from "./context.js";
import type { ExpressionCall, ExpressionEvaluator } from "./executor.js";

const PROMPT_EXPRESSION = /\{\{([\s\S]*?)\}\}/g;

/** Shared `{{ }}` extraction for the builder and prompt interpolation. */
export function extractPromptExpressions(prompt: string): string[] {
  return [...prompt.matchAll(PROMPT_EXPRESSION)].map((match) => match[1].trim());
}

export function promptExpressionPattern(): RegExp {
  return new RegExp(PROMPT_EXPRESSION.source, PROMPT_EXPRESSION.flags);
}

async function resolveExpression(
  expr: string,
  wf: WorkflowContext,
  expressions: ExpressionEvaluator,
  scopes: readonly string[],
  call?: ExpressionCall,
): Promise<string> {
  if (!expr || /[\r\n]/.test(expr)) throw new Error(`Expression must be a single line: ${expr}`);
  const value = await expressions.evaluate(expr, wf, scopes, call);
  if (value === undefined) throw new Error(`Expression returned undefined: ${expr}`);
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Each `{{ }}` is one expression line in the workflow language, the same kind `<goto>` runs. */
export async function interpolatePrompt(
  prompt: string,
  wf: WorkflowContext,
  expressions: ExpressionEvaluator,
  scopes: readonly string[] = [],
  call?: ExpressionCall,
): Promise<string> {
  const extracted = extractPromptExpressions(prompt);
  const pattern = promptExpressionPattern();
  let result = "";
  let last = 0;
  let cursor = 0;
  for (const match of prompt.matchAll(pattern)) {
    const index = match.index ?? 0;
    result += prompt.slice(last, index);
    result += await resolveExpression(extracted[cursor] ?? match[1].trim(), wf, expressions, scopes, {
      ...call,
      occurrence: cursor,
    });
    cursor += 1;
    last = index + match[0].length;
  }
  return result + prompt.slice(last);
}
