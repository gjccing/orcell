import { XmlCData, XmlElement, XmlText } from "libxml2-wasm";
import { cellReturnPath } from "../runtime/path.js";
import { validateWorkflowSemantics } from "../core/semantic.js";
import { validateWorkflowContracts } from "../executors/validate.js";
import type {
  ContainerNode,
  DescriptionNode,
  EnvironmentConfiguration,
  ExecutorConfig,
  ExitNode,
  GotoNode,
  InputNode,
  ExecutionMode,
  JoinMode,
  NestedContainer,
  NodeIdentity,
  OutputNode,
  SourceLocation,
  Step,
  Workflow,
} from "../core/types.js";
import { openValidatedDocument } from "./schema.js";
import { createDefaultTriggerRegistry, defaultTriggerType } from "../triggers/defaults.js";
import type { TriggerRegistry } from "../triggers/registry.js";
import { validateWorkflowTriggers } from "../triggers/validate.js";

function textWithoutAnnotations(element: XmlElement): string {
  let text = "";
  for (let node = element.firstChild; node; node = node.next) {
    if (node instanceof XmlText || node instanceof XmlCData) text += node.content;
  }
  return text;
}

function required(element: XmlElement, name: string): string {
  const value = element.attr(name)?.value.trim();
  if (!value) throw new Error(`<${element.name}> requires @${name}`);
  return value;
}

function optional(element: XmlElement, name: string): string | undefined {
  return element.attr(name)?.value;
}

function flag(element: XmlElement, name: string): boolean {
  const value = optional(element, name)?.trim();
  return value === "true" || value === "1";
}

function sourceOf(element: XmlElement): SourceLocation | undefined {
  return element.line > 0 ? { line: element.line } : undefined;
}

function identity(scopes: readonly string[], index: number, element: XmlElement, name?: string): NodeIdentity {
  const path = name === undefined
    ? (scopes.length === 0 ? "/" : `/${scopes.join("/")}`)
    : cellReturnPath(scopes, name);
  const source = sourceOf(element);
  return {
    path,
    scopes: [...scopes],
    ...(name === undefined ? {} : { name }),
    index,
    ...(source ? { source } : {}),
  };
}

function singleLine(node: XmlElement, noun: string): string {
  const text = textWithoutAnnotations(node).trim();
  if (!text) throw new Error(`<${node.name}> requires a ${noun}`);
  if (/[\r\n]/.test(text)) {
    const label = node.name === "goto" ? "Goto" : node.name === "exit" ? "Exit" : node.name === "output" ? "Output" : "Input";
    throw new Error(`${label} ${noun} must be a single line`);
  }
  return text;
}

function parseJson(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function parseTrigger(element: XmlElement, root: boolean): { trigger: string; triggerConfig: Record<string, unknown> } {
  const trigger = optional(element, "trigger")?.trim() || defaultTriggerType(root);
  const raw = optional(element, "trigger-config");
  const triggerConfig = raw === undefined || raw.trim() === ""
    ? {}
    : parseJsonObject(raw, `<${element.name}> @trigger-config`);
  return { trigger, triggerConfig };
}

function parseRuns(element: XmlElement, trigger: string, registry: TriggerRegistry): number | "unlimited" {
  const raw = optional(element, "runs");
  if (raw === undefined) {
    return registry.resolve(trigger).continuous ? "unlimited" : 1;
  }
  const text = raw.trim();
  if (text === "unlimited") return "unlimited";
  if (!/^[0-9]+$/.test(text)) {
    throw new Error(`<${element.name}> @runs must be a positive integer or unlimited`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`<${element.name}> @runs must be a positive integer or unlimited`);
  }
  return value;
}

function parseLifetime(element: XmlElement): number | undefined {
  const raw = optional(element, "lifetime")?.trim();
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`<${element.name}> @lifetime must be an integer from 1 through ${MAX_TIMEOUT_MS}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new Error(`<${element.name}> @lifetime must be an integer from 1 through ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

function parseModeJoin(element: XmlElement): { mode: ExecutionMode; join?: JoinMode } {
  const modeRaw = optional(element, "mode")?.trim() || "sequential";
  if (modeRaw !== "sequential" && modeRaw !== "parallel") {
    throw new Error(`<${element.name}> @mode must be sequential or parallel`);
  }
  const joinRaw = optional(element, "join")?.trim();
  if (joinRaw !== undefined && joinRaw !== "all" && joinRaw !== "race") {
    throw new Error(`<${element.name}> @join must be all or race`);
  }
  if (joinRaw && modeRaw !== "parallel") {
    throw new Error(`<${element.name}> @join requires mode="parallel"`);
  }
  return {
    mode: modeRaw,
    ...(modeRaw === "parallel" ? { join: (joinRaw ?? "all") as JoinMode } : {}),
  };
}

function parseSchedule(element: XmlElement, root: boolean, registry: TriggerRegistry): {
  trigger: string;
  triggerConfig: Record<string, unknown>;
  runs: number | "unlimited";
  lifetime?: number;
  timeout?: number;
  mode: ExecutionMode;
  join?: JoinMode;
  concurrency: number;
} {
  const trigger = parseTrigger(element, root);
  const timeout = timeoutMilliseconds(element);
  const lifetime = parseLifetime(element);
  return {
    ...trigger,
    runs: parseRuns(element, trigger.trigger, registry),
    ...(lifetime !== undefined ? { lifetime } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...parseModeJoin(element),
    concurrency: parseConcurrency(element),
  };
}

function parseConcurrency(element: XmlElement): number {
  const raw = optional(element, "concurrency");
  if (raw === undefined) return 1;
  const text = raw.trim();
  if (!/^[0-9]+$/.test(text)) {
    throw new Error(`<${element.name}> @concurrency must be a positive integer`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`<${element.name}> @concurrency must be a positive integer`);
  }
  return value;
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  const parsed = parseJson(raw, label);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function positiveInteger(element: XmlElement, name: string): number | undefined {
  const raw = optional(element, name)?.trim();
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`<${element.name}> @${name} must be a positive integer`);
  }
  return value;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function timeoutMilliseconds(element: XmlElement): number | undefined {
  const raw = optional(element, "timeout")?.trim();
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`<${element.name}> @timeout must be an integer from 1 through ${MAX_TIMEOUT_MS}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new Error(`<${element.name}> @timeout must be an integer from 1 through ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

function assertStepChildren(element: XmlElement): void {
  for (let node = element.firstChild; node; node = node.next) {
    if (!(node instanceof XmlElement)) continue;
    if (node.name === "comment-start" || node.name === "comment-end") continue;
    throw new Error(`<step> cannot contain <${node.name}>`);
  }
}

function parseStep(element: XmlElement, scopes: readonly string[], index: number): Step {
  const name = required(element, "name");
  const executor = required(element, "executor");
  assertStepChildren(element);
  const rawConfig = optional(element, "config");
  const parsedConfig = rawConfig === undefined ? {} : parseJsonObject(rawConfig, `<step name="${name}"> @config`);
  if ("executor" in parsedConfig) {
    throw new Error(`<step name="${name}"> @config cannot set executor`);
  }
  const config = { executor, ...parsedConfig } as ExecutorConfig;
  const rawOutput = optional(element, "output");
  const retry = positiveInteger(element, "retry");
  const timeout = timeoutMilliseconds(element);
  return {
    type: "step",
    identity: identity(scopes, index, element, name),
    name,
    executor,
    content: textWithoutAnnotations(element),
    config,
    ...(rawOutput !== undefined ? { output: { schema: parseJson(rawOutput, `<step name="${name}"> @output`) } } : {}),
    ...(retry !== undefined ? { retry: { retries: retry } } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    static: flag(element, "static"),
  };
}

function parseOutput(element: XmlElement, scopes: readonly string[], index: number): OutputNode {
  return {
    type: "output",
    identity: identity(scopes, index, element),
    expression: singleLine(element, "expression"),
  };
}

function parseNodes(root: XmlElement, scopes: readonly string[], registry: TriggerRegistry): { nodes: ContainerNode[]; output?: OutputNode } {
  const nodes: ContainerNode[] = [];
  let output: OutputNode | undefined;
  let index = 0;
  for (let node = root.firstChild; node; node = node.next) {
    if (!(node instanceof XmlElement)) continue;
    if (node.name === "comment-start" || node.name === "comment-end") continue;
    if (node.name === "output") {
      if (output) throw new Error(`<${root.name}> already has an <output>`);
      output = parseOutput(node, scopes, index);
      index += 1;
      continue;
    }
    if (node.name === "description") {
      const description: DescriptionNode = {
        type: "description",
        identity: identity(scopes, index, node),
        text: textWithoutAnnotations(node),
        static: flag(node, "static"),
      };
      nodes.push(description);
      index += 1;
      continue;
    }
    if (node.name === "input") {
      const input: InputNode = {
        type: "input",
        identity: identity(scopes, index, node, required(node, "name")),
        name: required(node, "name"),
        expression: singleLine(node, "expression"),
      };
      nodes.push(input);
      index += 1;
      continue;
    }
    if (node.name === "scope") {
      const name = required(node, "name");
      const nestedContent = parseNodes(node, [...scopes, name], registry);
      const nestedSchedule = parseSchedule(node, false, registry);
      const nested: NestedContainer = {
        type: "scope",
        identity: identity(scopes, index, node, name),
        name,
        mode: nestedSchedule.mode,
        ...(nestedSchedule.join ? { join: nestedSchedule.join } : {}),
        isolated: flag(node, "isolated"),
        trigger: nestedSchedule.trigger,
        triggerConfig: nestedSchedule.triggerConfig,
        runs: nestedSchedule.runs,
        ...(nestedSchedule.lifetime !== undefined ? { lifetime: nestedSchedule.lifetime } : {}),
        ...(nestedSchedule.timeout !== undefined ? { timeout: nestedSchedule.timeout } : {}),
        concurrency: nestedSchedule.concurrency,
        nodes: nestedContent.nodes,
        ...(nestedContent.output ? { output: nestedContent.output } : {}),
      };
      nodes.push(nested);
      index += 1;
      continue;
    }
    if (node.name === "goto") {
      const goto: GotoNode = {
        type: "goto",
        identity: identity(scopes, index, node),
        condition: singleLine(node, "condition"),
        target: required(node, "target"),
      };
      nodes.push(goto);
      index += 1;
      continue;
    }
    if (node.name === "exit") {
      const stop = optional(node, "stop")?.trim() || "scope";
      if (stop !== "scope" && stop !== "all") throw new Error(`<exit> has an invalid stop '${stop}'`);
      const exit: ExitNode = {
        type: "exit",
        identity: identity(scopes, index, node),
        condition: singleLine(node, "condition"),
        stop,
      };
      nodes.push(exit);
      index += 1;
      continue;
    }
    if (node.name !== "step") {
      throw new Error(`Unsupported element <${node.name}> in <${root.name}>`);
    }
    nodes.push(parseStep(node, scopes, index));
    index += 1;
  }
  return { nodes, ...(output ? { output } : {}) };
}

/** `javascript`, `typescript`, or either followed by `@major.minor.patch`. */
function workflowEnv(value: string | undefined): { lang: "javascript" | "typescript"; version?: string } {
  const raw = value?.trim() || "javascript";
  const at = raw.indexOf("@");
  const lang = at === -1 ? raw : raw.slice(0, at);
  const version = at === -1 ? undefined : raw.slice(at + 1).trim();
  if (lang !== "javascript" && lang !== "typescript") throw new Error(`<workflow> has an invalid env '${raw}'`);
  if (at !== -1 && !version) throw new Error("Workflow has an invalid Node.js version '' (expected major.minor.patch)");
  return { lang, version };
}

function parseEnvironment(root: XmlElement): EnvironmentConfiguration {
  const { lang, version } = workflowEnv(optional(root, "env"));
  return {
    lang,
    version,
    dependencies: optional(root, "dependencies"),
  };
}

/** Map a validated XML document onto the hierarchical workflow model. Document order is preserved. */
export function parseWorkflow(root: XmlElement, registry: TriggerRegistry = createDefaultTriggerRegistry()): Workflow {
  const content = parseNodes(root, [], registry);
  const schedule = parseSchedule(root, true, registry);
  return {
    environment: parseEnvironment(root),
    root: {
      type: "workflow",
      identity: {
        path: "/",
        scopes: [],
        index: 0,
        ...(sourceOf(root) ? { source: sourceOf(root) } : {}),
      },
      mode: schedule.mode,
      ...(schedule.join ? { join: schedule.join } : {}),
      trigger: schedule.trigger,
      triggerConfig: schedule.triggerConfig,
      runs: schedule.runs,
      ...(schedule.lifetime !== undefined ? { lifetime: schedule.lifetime } : {}),
      ...(schedule.timeout !== undefined ? { timeout: schedule.timeout } : {}),
      concurrency: schedule.concurrency,
      nodes: content.nodes,
      ...(content.output ? { output: content.output } : {}),
    },
  };
}

/** Validate well-formedness and the v0.1.0 XSD contract, then semantic rules. */
export async function validateWorkflow(path: string, registry: TriggerRegistry = createDefaultTriggerRegistry()): Promise<void> {
  await loadWorkflow(path, registry);
}

/** Validate, parse, and check semantics. Comment markers stay out of step content. */
export async function loadWorkflow(path: string, registry: TriggerRegistry = createDefaultTriggerRegistry()): Promise<Workflow> {
  const document = await openValidatedDocument(path);
  try {
    const workflow = parseWorkflow(document.root, registry);
    validateWorkflowSemantics(workflow);
    validateWorkflowTriggers(workflow, registry);
    validateWorkflowContracts(workflow);
    return workflow;
  } finally {
    document.dispose();
  }
}
