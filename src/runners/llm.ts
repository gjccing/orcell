import { Ajv } from "ajv";
import type { PreparedEnvironment } from "../loaders/environment.js";
import type { WorkflowContext } from "../core/context.js";
import type { RunLogger } from "../core/logger.js";
import type { LlmCell } from "../core/types.js";
import { interpolatePrompt } from "../core/expressions.js";
import { parseLlmModel } from "./llm-model.js";
import { runSubscriptionCli } from "./subscription-cli.js";
import { tokenUsageFromGateway, type TokenUsage } from "./token-usage.js";

function extractJsonValue(text: string): string | undefined {
  const start = text.search(/[{[]/);
  if (start < 0) return undefined;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "{" || char === "[") stack.push(char);
    else if (char === "}" || char === "]") {
      const open = stack.pop();
      if ((char === "}" && open !== "{") || (char === "]" && open !== "[")) return undefined;
      if (stack.length === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

function parseModelJson(cellName: string, content: string): unknown {
  const trimmed = content.trim();
  const candidates = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(content);
  if (fenced) candidates.push(fenced[1].trim());
  const embedded = extractJsonValue(trimmed);
  if (embedded) candidates.push(embedded);
  for (const candidate of candidates) {
    try { return JSON.parse(candidate) as unknown; }
    catch { /* The model may wrap the object in prose or a markdown fence. */ }
  }
  throw new Error(`LLM cell '${cellName}' returned invalid JSON: ${trimmed.slice(0, 300)}`);
}

function canRetry(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return !message.startsWith("Missing API key") && !message.includes("not signed in") && !message.includes("login did not finish");
}

interface LlmText {
  text: string;
  usage?: TokenUsage;
}

async function runGateway(cell: LlmCell, wf: WorkflowContext, prompt: string): Promise<LlmText> {
  const keyName = cell.key?.startsWith("env:") ? cell.key.slice(4) : (cell.key ?? "AI_GATEWAY_API_KEY");
  const key = wf.env(keyName);
  if (!key) throw new Error(`Missing API key environment variable: ${keyName}`);

  const payload: Record<string, unknown> = {
    model: cell.model,
    messages: [{ role: "user", content: prompt }],
  };
  if (cell.outputSchema !== undefined) {
    payload.response_format = {
      type: "json_schema",
      json_schema: {
        name: cell.name.replace(/[^\w-]/g, "_") || "output",
        schema: cell.outputSchema,
      },
    };
  }
  if (cell.maxOutputTokens !== undefined) payload.max_tokens = cell.maxOutputTokens;
  if (cell.temperature !== undefined) payload.temperature = cell.temperature;
  if (cell.reasoningEffort !== undefined) payload.reasoning_effort = cell.reasoningEffort;

  const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`AI Gateway returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[]; usage?: unknown };
  const content = body.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error(`LLM cell '${cell.name}' returned no text`);
  return { text: content, usage: tokenUsageFromGateway(body.usage) };
}

function readOutput(cell: LlmCell, content: string): unknown {
  if (cell.outputSchema === undefined) return content;
  const parsed = parseModelJson(cell.name, content);
  const validate = new Ajv({ allErrors: true }).compile(cell.outputSchema as object);
  if (!validate(parsed)) throw new Error(`LLM cell '${cell.name}' output does not match schema: ${JSON.stringify(validate.errors)}`);
  return parsed;
}

async function reportRetry(cell: LlmCell, logger: RunLogger, attempt: number, error: Error): Promise<void> {
  const message = error.message.slice(0, 300);
  process.stderr.write(`LLM cell '${cell.name}' retry ${attempt}: ${message}\n`);
  await logger.write("llm-retry", { cell: cell.name, attempt, message });
}

export async function runLlmCell(cell: LlmCell, wf: WorkflowContext, logger: RunLogger, environment: PreparedEnvironment): Promise<unknown> {
  const prompt = await interpolatePrompt(cell.prompt, wf, environment, cell.scopes ?? []);
  const target = parseLlmModel(cell.model);
  const attempts = (cell.retry ?? 0) + 1;
  let note = "";
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let completion: LlmText;
    try {
      completion = target.kind === "cli"
        ? await runSubscriptionCli(target.cli, target.model, prompt + note, cell.outputSchema)
        : await runGateway(cell, wf, prompt + note);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt === attempts || !canRetry(lastError)) throw lastError;
      await reportRetry(cell, logger, attempt, lastError);
      note = cell.outputSchema === undefined ? "" : `\n\nThe previous reply was rejected: ${lastError.message.slice(0, 500)}\nReturn only a JSON value that matches the schema.`;
      continue;
    }
    const usage = completion.usage;
    await logger.write("usage", {
      cell: cell.name,
      model: cell.model,
      attempt,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      totalTokens: usage?.totalTokens ?? null,
      ...(usage?.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
      ...(usage?.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    });
    try {
      return readOutput(cell, completion.text);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt === attempts) break;
      await reportRetry(cell, logger, attempt, lastError);
      note = `\n\nThe previous reply was rejected: ${lastError.message.slice(0, 500)}\nReturn only a JSON value that matches the schema.`;
    }
  }
  throw lastError ?? new Error(`LLM cell '${cell.name}' failed`);
}
