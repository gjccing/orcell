import type { ExecutorConfig, LlmExecutorConfig, Step } from "../core/types.js";
import { interpolatePrompt } from "../runtime/expressions.js";
import { CancelledError, ExecutorError, throwIfAborted } from "../runtime/errors.js";
import type { Executor, ExpressionEvaluator, InvocationContext, InvocationResult } from "../runtime/executor.js";
import type { EventPublisher } from "../events/publisher.js";
import { parseLlmModel } from "../runners/llm-model.js";
import { runSubscriptionCli } from "../runners/subscription-cli.js";
import { tokenUsageFromGateway, type TokenUsage } from "../runners/token-usage.js";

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

function isNonRetryable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("Missing API key") || message.includes("not signed in") || message.includes("login did not finish");
}

interface LlmText {
  text: string;
  usage?: TokenUsage;
}

function isLlmConfig(config: ExecutorConfig): config is LlmExecutorConfig {
  return config.executor === "llm" && "model" in config && typeof config.model === "string";
}

function llmConfig(step: Step): LlmExecutorConfig {
  if (step.executor !== "llm" || !isLlmConfig(step.config)) {
    throw new Error(`Step '${step.name}' is not an LLM executor`);
  }
  return step.config;
}

function retryNote(step: Step, previousError: Error | undefined): string {
  if (!previousError) return "";
  if (step.output === undefined) return "";
  return `\n\nThe previous reply was rejected: ${previousError.message.slice(0, 500)}\nReturn only a JSON value that matches the schema.`;
}

async function runGateway(step: Step, context: InvocationContext, prompt: string): Promise<LlmText> {
  const config = llmConfig(step);
  const keyName = config.key?.startsWith("env:") ? config.key.slice(4) : (config.key ?? "AI_GATEWAY_API_KEY");
  const key = context.wf.env(keyName);
  if (!key) throw new ExecutorError(`Missing API key environment variable: ${keyName}`, false);

  const schema = step.output?.schema;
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

  const timeout = AbortSignal.timeout(120_000);
  const signal = context.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
  const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) throw new Error(`AI Gateway returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[]; usage?: unknown };
  const content = body.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error(`LLM cell '${step.name}' returned no text`);
  return { text: content, usage: tokenUsageFromGateway(body.usage) };
}

/** LLM executor. It turns a model reply into a data value. Schema checks belong to the runtime. */
export class LlmExecutor implements Executor {
  readonly kind = "llm";

  constructor(private readonly expressions: ExpressionEvaluator) {}

  validate(step: Step): void {
    const config = llmConfig(step);
    if (!config.model) throw new Error(`<llm name="${step.name}"> requires @model`);
  }

  async execute(step: Step, context: InvocationContext): Promise<InvocationResult> {
    this.validate(step);
    throwIfAborted(context.signal);
    const config = llmConfig(step);
    let prompt: string;
    try {
      prompt = await interpolatePrompt(step.content, context.wf, this.expressions, context.scopes, {
        nodeId: context.nodeId,
        visitId: context.visitId,
        attemptId: context.attemptId,
      });
    } catch (error) {
      if (context.signal?.aborted) throw new CancelledError();
      throw new ExecutorError(error instanceof Error ? error.message : String(error), false);
    }
    const target = parseLlmModel(config.model);
    const note = retryNote(step, context.previousError);
    let completion: LlmText;
    try {
      completion = target.kind === "cli"
        ? await runSubscriptionCli(target.cli, target.model, prompt + note, step.output?.schema, context.signal)
        : await runGateway(step, context, prompt + note);
    } catch (error) {
      if (context.signal?.aborted) throw new CancelledError();
      if (isNonRetryable(error)) {
        throw error instanceof ExecutorError ? error : new ExecutorError(error instanceof Error ? error.message : String(error), false);
      }
      throw error;
    }
    const usage = completion.usage;
    await context.events.publish({
      type: "usage",
      nodeId: context.nodeId,
      visitId: context.visitId,
      attemptId: context.attemptId,
      payload: {
        cell: step.name,
        model: config.model,
        attempt: context.attempt,
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        totalTokens: usage?.totalTokens ?? null,
        ...(usage?.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
        ...(usage?.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
      },
    });
    const value = step.output === undefined ? completion.text : parseModelJson(step.name, completion.text);
    return { value };
  }

  async reportRetry(step: Step, events: EventPublisher, attempt: number, error: Error, context: InvocationContext): Promise<void> {
    const message = error.message.slice(0, 300);
    process.stderr.write(`LLM cell '${step.name}' retry ${attempt}: ${message}\n`);
    await events.publish({
      type: "retry",
      nodeId: context.nodeId,
      visitId: context.visitId,
      attemptId: context.attemptId,
      payload: { cell: step.name, attempt, message },
    });
  }
}
