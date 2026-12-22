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
  NestedContainer,
  NodeIdentity,
  SourceLocation,
  Step,
  Workflow,
} from "../core/types.js";
import { openValidatedDocument } from "./schema.js";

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
    const label = node.name === "goto" ? "Goto" : node.name === "exit" ? "Exit" : "Input";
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

function parseNodes(root: XmlElement, scopes: readonly string[]): ContainerNode[] {
  const nodes: ContainerNode[] = [];
  for (let node = root.firstChild; node; node = node.next) {
    if (!(node instanceof XmlElement)) continue;
    if (node.name === "comment-start" || node.name === "comment-end") continue;
    const index = nodes.length;
    if (node.name === "description") {
      const description: DescriptionNode = {
        type: "description",
        identity: identity(scopes, index, node),
        text: textWithoutAnnotations(node),
        static: flag(node, "static"),
      };
      nodes.push(description);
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
      continue;
    }
    if (node.name === "scope") {
      const name = required(node, "name");
      const nested: NestedContainer = {
        type: "scope",
        identity: identity(scopes, index, node, name),
        name,
        mode: "sequential",
        nodes: parseNodes(node, [...scopes, name]),
      };
      nodes.push(nested);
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
      continue;
    }
    if (node.name !== "step") {
      throw new Error(`Unsupported element <${node.name}> in <${root.name}>`);
    }
    nodes.push(parseStep(node, scopes, index));
  }
  return nodes;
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
export function parseWorkflow(root: XmlElement): Workflow {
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
      mode: "sequential",
      nodes: parseNodes(root, []),
    },
  };
}

/** Validate well-formedness and the v0.1.0 XSD contract, then semantic rules. */
export async function validateWorkflow(path: string): Promise<void> {
  await loadWorkflow(path);
}

/** Validate, parse, and check semantics. Comment markers stay out of step content. */
export async function loadWorkflow(path: string): Promise<Workflow> {
  const document = await openValidatedDocument(path);
  try {
    const workflow = parseWorkflow(document.root);
    validateWorkflowSemantics(workflow);
    validateWorkflowContracts(workflow);
    return workflow;
  } finally {
    document.dispose();
  }
}
