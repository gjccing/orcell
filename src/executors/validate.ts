import type { LlmExecutorConfig, Step, Workflow, WorkflowNode } from "../core/types.js";
import { validateOutputSchema } from "../runtime/output.js";

const LLM_CONFIG_KEYS = new Set(["executor", "model", "key", "maxOutputTokens", "temperature", "reasoningEffort"]);
const CODE_CONFIG_KEYS = new Set(["executor"]);
const SUBSCRIPTION_CLIS = new Set(["cursor", "claude", "codex"]);
const GATEWAY_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const CLI_MODEL = /^(cursor|claude|codex)\/[^/\s]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rejectUnknown(config: Record<string, unknown>, allowed: Set<string>, step: Step): void {
  for (const key of Object.keys(config)) {
    if (!allowed.has(key)) {
      throw new Error(`Step '${step.name}' executor '${step.executor}' does not support config field '${key}'`);
    }
  }
}

function requireString(value: unknown, step: Step, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Step '${step.name}' config.${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, step: Step, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, step, field);
}

function optionalPositiveInteger(value: unknown, step: Step, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Step '${step.name}' config.${field} must be a positive integer`);
  }
  return value;
}

function optionalTemperature(value: unknown, step: Step): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || Number.isNaN(value) || value < 0 || value > 2) {
    throw new Error(`Step '${step.name}' config.temperature must be a number from 0 through 2`);
  }
  return value;
}

function validLlmModel(model: string): boolean {
  if (SUBSCRIPTION_CLIS.has(model)) return true;
  if (CLI_MODEL.test(model)) return true;
  return GATEWAY_MODEL.test(model);
}

/** Code executor has no dedicated settings. Extra fields are rejected. */
export function validateCodeStep(step: Step): void {
  if (step.executor !== "code" || step.config.executor !== "code") {
    throw new Error(`Step '${step.name}' is not a code executor`);
  }
  if (!isPlainObject(step.config)) {
    throw new Error(`Step '${step.name}' config must be an object`);
  }
  rejectUnknown(step.config, CODE_CONFIG_KEYS, step);
}

/** LLM executor settings live in config. This check does not call a model or prepare an environment. */
export function validateLlmStep(step: Step): LlmExecutorConfig {
  if (step.executor !== "llm" || step.config.executor !== "llm") {
    throw new Error(`Step '${step.name}' is not an LLM executor`);
  }
  if (!isPlainObject(step.config)) {
    throw new Error(`Step '${step.name}' config must be an object`);
  }
  rejectUnknown(step.config, LLM_CONFIG_KEYS, step);
  const model = requireString(step.config.model, step, "model");
  if (!validLlmModel(model)) {
    throw new Error(`Step '${step.name}' config.model '${model}' is not a supported LLM model`);
  }
  const key = optionalString(step.config.key, step, "key");
  const maxOutputTokens = optionalPositiveInteger(step.config.maxOutputTokens, step, "maxOutputTokens");
  const temperature = optionalTemperature(step.config.temperature, step);
  const reasoningEffort = optionalString(step.config.reasoningEffort, step, "reasoningEffort");
  return {
    executor: "llm",
    model,
    ...(key !== undefined ? { key } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

/** Supported executors and their config. Unknown names are rejected before execution. */
export function validateStepExecutor(step: Step): void {
  if (step.executor === "code") validateCodeStep(step);
  else if (step.executor === "llm") validateLlmStep(step);
  else throw new Error(`Executor '${step.executor}' is not supported`);
  if (step.output !== undefined) validateOutputSchema(step.output.schema, step.name);
}

function walk(nodes: readonly WorkflowNode[]): void {
  for (const node of nodes) {
    if (node.type === "scope") {
      walk(node.nodes);
      continue;
    }
    if (node.type === "step") validateStepExecutor(node);
  }
}

/** Executor config and output schema checks. Does not create a worker or prepare an environment. */
export function validateWorkflowContracts(workflow: Workflow): void {
  walk(workflow.nodes);
}
