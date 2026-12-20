import { Ajv } from "ajv";
import type { PreparedEnvironment } from "../loaders/environment.js";
import type { WorkflowContext } from "../core/context.js";
import type { RunLogger } from "../core/logger.js";
import type { LlmExecutorConfig, Step } from "../core/types.js";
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

function llmConfig(step: Step): LlmExecutorConfig {
  if (step.executor !== "llm" || step.config.executor !== "llm") {
    throw new Error(`Step '${step.name}' is not an LLM executor`);
  }
  return step.config;
}

function outputSchema(step: Step): unknown {
  return step.output?.schema;
}

async function runGateway(step: Step, wf: WorkflowContext, prompt: string): Promise<LlmText> {
  const config = llmConfig(step);
  const keyName = config.key?.startsWith("env:") ? config.key.slice(4) : (config.key ?? "AI_GATEWAY_API_KEY");
  const key = wf.env(keyName);
  if (!key) throw new Error(`Missing API key environment variable: ${keyName}`);

  const schema = outputSchema(step);
  const payload: Record<string, unknown> = {
    model: config.model,
    messages: [{ role: "user", content: prompt }],
  };
  if (schema !== undefined) {
    payload.response_format = {
      type: "json_schema",
      json_schema: {
        name: step.name.replace(/[^\w-]/g, "_") || "output",
        schema,
      },
    };
  }
  if (config.maxOutputTokens !== undefined) payload.max_tokens = config.maxOutputTokens;
  if (config.temperature !== undefined) payload.temperature = config.temperature;
  if (config.reasoningEffort !== undefined) payload.reasoning_effort = config.reasoningEffort;

  const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`AI Gateway returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[]; usage?: unknown };
  const content = body.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error(`LLM cell '${step.name}' returned no text`);
  return { text: content, usage: tokenUsageFromGateway(body.usage) };
}

function readOutput(step: Step, content: string): unknown {
  const schema = outputSchema(step);
  if (schema === undefined) return content;
  const parsed = parseModelJson(step.name, content);
  const validate = new Ajv({ allErrors: true }).compile(schema as object);
  if (!validate(parsed)) throw new Error(`LLM cell '${step.name}' output does not match schema: ${JSON.stringify(validate.errors)}`);
  return parsed;
}

async function reportRetry(step: Step, logger: RunLogger, attempt: number, error: Error): Promise<void> {
  const message = error.message.slice(0, 300);
  process.stderr.write(`LLM cell '${step.name}' retry ${attempt}: ${message}\n`);
  await logger.write("llm-retry", { cell: step.name, attempt, message });
}

export async function runLlmCell(step: Step, wf: WorkflowContext, logger: RunLogger, environment: PreparedEnvironment): Promise<unknown> {
  const config = llmConfig(step);
  const schema = outputSchema(step);
  const prompt = await interpolatePrompt(step.content, wf, environment, step.identity.scopes);
  const target = parseLlmModel(config.model);
  const attempts = (step.retry?.retries ?? 0) + 1;
  let note = "";
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let completion: LlmText;
    try {
      completion = target.kind === "cli"
        ? await runSubscriptionCli(target.cli, target.model, prompt + note, schema)
        : await runGateway(step, wf, prompt + note);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt === attempts || !canRetry(lastError)) throw lastError;
      await reportRetry(step, logger, attempt, lastError);
      note = schema === undefined ? "" : `\n\nThe previous reply was rejected: ${lastError.message.slice(0, 500)}\nReturn only a JSON value that matches the schema.`;
      continue;
    }
    const usage = completion.usage;
    await logger.write("usage", {
      cell: step.name,
      model: config.model,
      attempt,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      totalTokens: usage?.totalTokens ?? null,
      ...(usage?.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
      ...(usage?.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    });
    try {
      return readOutput(step, completion.text);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt === attempts) break;
      await reportRetry(step, logger, attempt, lastError);
      note = `\n\nThe previous reply was rejected: ${lastError.message.slice(0, 500)}\nReturn only a JSON value that matches the schema.`;
    }
  }
  throw lastError ?? new Error(`LLM cell '${step.name}' failed`);
}
