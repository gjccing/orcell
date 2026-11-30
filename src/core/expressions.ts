import type { PreparedEnvironment } from "../loaders/environment.js";
import { evaluateExpressionLine } from "../runners/expression.js";
import type { WorkflowContext } from "./context.js";

function drill(value: unknown, path: string): unknown {
  return path ? path.split(".").reduce<unknown>((current, key) => {
    if (current === null || typeof current !== "object") return undefined;
    return (current as Record<string, unknown>)[key];
  }, value) : value;
}

function render(expr: string, value: unknown): string {
  if (value === undefined) throw new Error(`Unresolved prompt expression: ${expr}`);
  return typeof value === "string" ? value : JSON.stringify(value);
}

async function resolveExpression(expr: string, wf: WorkflowContext, environment: PreparedEnvironment): Promise<string> {
  const method = /^wf\.(getState|getReturn|getReturns|env)\(\s*["']([^"']+)["']\s*\)(?:\.([\w.]+))?$/.exec(expr);
  const fromLabel = /^([\w-]+)\.return(?:\.([\w.]+))?$/.exec(expr);
  if (method || fromLabel) {
    let value: unknown;
    if (method) {
      const [, fn, key, path = ""] = method;
      switch (fn) {
        case "getState": value = wf.getState(key); break;
        case "getReturn": value = wf.getReturn(key); break;
        case "getReturns": value = wf.getReturns(key); break;
        case "env": value = wf.env(key); break;
      }
      value = drill(value, path);
    } else {
      value = drill(wf.getReturn(fromLabel?.[1] ?? ""), fromLabel?.[2] ?? "");
    }
    return render(expr, value);
  }
  if (!expr) throw new Error("Unsupported prompt expression");
  if (/[\r\n]/.test(expr)) throw new Error(`Expression must be a single line: ${expr}`);
  const value = await evaluateExpressionLine(expr, wf, environment);
  if (value === undefined) throw new Error(`Expression returned undefined: ${expr}`);
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Existing `{{ }}` lookups stay in this process. Any other single line runs in `environment`. */
export async function interpolatePrompt(prompt: string, wf: WorkflowContext, environment: PreparedEnvironment): Promise<string> {
  if (!environment.execPath) throw new Error("Expression environment has no Node.js binary");
  const pattern = /\{\{([\s\S]*?)\}\}/g;
  let result = "";
  let last = 0;
  for (const match of prompt.matchAll(pattern)) {
    const index = match.index ?? 0;
    result += prompt.slice(last, index);
    result += await resolveExpression(match[1].trim(), wf, environment);
    last = index + match[0].length;
  }
  return result + prompt.slice(last);
}
