import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { XmlCData, XmlDocument, XmlElement, XmlText, XsdValidator } from "libxml2-wasm";
import { cellReturnPath, resolveReturnPath } from "../core/path.js";
import type { CodeCell, ExitStep, GotoStep, InputStep, LlmCell, Workflow, WorkflowStep } from "../core/types.js";

const SCHEMA_PATH = fileURLToPath(new URL("../../schemas/workflow.xsd", import.meta.url));

function textWithoutAnnotations(element: XmlElement): string {
  let text = "";
  for (let node = element.firstChild; node; node = node.next) {
    if (node instanceof XmlText || node instanceof XmlCData) text += node.content;
  }
  return text;
}

function child(element: XmlElement, name: string): XmlElement | undefined {
  for (let node = element.firstChild; node; node = node.next) {
    if (node instanceof XmlElement && node.name === name) return node;
  }
  return undefined;
}

function required(element: XmlElement, name: string): string {
  const value = element.attr(name)?.value.trim();
  if (!value) throw new Error(`<${element.name}> requires @${name}`);
  return value;
}

function optional(element: XmlElement, name: string): string | undefined {
  return element.attr(name)?.value;
}

function segmentName(element: XmlElement): string {
  const value = required(element, "name");
  if (value.includes("/") || value === "." || value === "..") {
    throw new Error(`<${element.name} name="${value}"> is not a valid path segment`);
  }
  return value;
}

function assertPathNames(root: XmlElement): void {
  const visit = (element: XmlElement): void => {
    if ((element.name === "code" || element.name === "llm" || element.name === "scope" || element.name === "input") && element.attr("name")) {
      segmentName(element);
    }
    for (let node = element.firstChild; node; node = node.next) {
      if (node instanceof XmlElement) visit(node);
    }
  };
  visit(root);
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

function cellsFrom(root: XmlElement, scopes: readonly string[] = []): WorkflowStep[] {
  const inputs: InputStep[] = [];
  const cells: WorkflowStep[] = [];
  for (let node = root.firstChild; node; node = node.next) {
    if (!(node instanceof XmlElement)) continue;
    if (node.name === "description" || node.name === "comment-start" || node.name === "comment-end") continue;
    if (node.name === "input") {
      const step: InputStep = {
        kind: "input",
        name: segmentName(node),
        expression: singleLine(node, "expression"),
        scopes: [...scopes],
      };
      inputs.push(step);
      continue;
    }
    if (node.name === "scope") {
      cells.push(...cellsFrom(node, [...scopes, segmentName(node)]));
      continue;
    }
    if (node.name === "goto" || node.name === "exit") {
      const condition = singleLine(node, "condition");
      if (node.name === "goto") {
        const step: GotoStep = {
          kind: "goto",
          condition,
          target: required(node, "target"),
          scopes: [...scopes],
        };
        cells.push(step);
      } else {
        const stop = optional(node, "stop")?.trim() || "scope";
        if (stop !== "scope" && stop !== "all") throw new Error(`<exit> has an invalid stop '${stop}'`);
        const step: ExitStep = { kind: "exit", condition, stop, scopes: [...scopes] };
        cells.push(step);
      }
      continue;
    }
    if (node.name !== "code" && node.name !== "llm") {
      throw new Error(`Unsupported element <${node.name}> in <${root.name}>`);
    }
    const name = segmentName(node);
    if (node.name === "code") {
      const cell: CodeCell = {
        kind: "code",
        name,
        source: textWithoutAnnotations(node),
        ...(scopes.length > 0 ? { scopes: [...scopes] } : {}),
      };
      cells.push(cell);
    } else {
      const prompt = child(node, "prompt");
      if (!prompt) throw new Error(`<llm name="${name}"> requires <prompt>`);
      const output = child(node, "output");
      const maxOutputTokens = optional(node, "max-output-tokens");
      const temperature = optional(node, "temperature");
      const retry = optional(node, "retry");
      const cell: LlmCell = {
        kind: "llm",
        name,
        model: required(node, "model"),
        key: optional(node, "key"),
        prompt: textWithoutAnnotations(prompt),
        outputSchema: output ? JSON.parse(textWithoutAnnotations(output)) as unknown : undefined,
        maxOutputTokens: maxOutputTokens !== undefined ? Number(maxOutputTokens) : undefined,
        temperature: temperature !== undefined ? Number(temperature) : undefined,
        reasoningEffort: optional(node, "reasoning-effort"),
        retry: retry !== undefined ? Number(retry) : undefined,
        ...(scopes.length > 0 ? { scopes: [...scopes] } : {}),
      };
      cells.push(cell);
    }
  }
  return [...inputs, ...cells];
}

async function openValidated(path: string): Promise<XmlDocument> {
  const [xmlSource, schemaSource] = await Promise.all([
    readFile(path),
    readFile(SCHEMA_PATH),
  ]);
  const schemaDocument = XmlDocument.fromBuffer(schemaSource);
  let validator: XsdValidator | undefined;
  let workflowDocument: XmlDocument | undefined;
  try {
    validator = XsdValidator.fromDoc(schemaDocument);
    workflowDocument = XmlDocument.fromBuffer(xmlSource);
    validator.validate(workflowDocument);
    const document = workflowDocument;
    workflowDocument = undefined;
    return document;
  } catch (error) {
    workflowDocument?.dispose();
    throw new Error(`XML/XSD validation failed for '${path}': ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    validator?.dispose();
    schemaDocument.dispose();
  }
}

function assertGotoTargets(cells: readonly WorkflowStep[]): void {
  const addresses = new Set(
    cells.flatMap((cell) => cell.kind === "code" || cell.kind === "llm" ? [cellReturnPath(cell.scopes, cell.name)] : []),
  );
  for (const cell of cells) {
    if (cell.kind !== "goto") continue;
    const address = resolveReturnPath(cell.target, cell.scopes);
    if (!addresses.has(address)) throw new Error(`Goto target '${cell.target}' was not found`);
  }
}

/** Validate well-formedness and the v0.0.5 XSD contract. */
export async function validateWorkflow(path: string): Promise<void> {
  const document = await openValidated(path);
  try {
    assertPathNames(document.root);
    assertGotoTargets(cellsFrom(document.root));
  } finally {
    document.dispose();
  }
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

function workflowFrom(root: XmlElement): Workflow {
  const { lang, version } = workflowEnv(optional(root, "env"));
  const cells = cellsFrom(root);
  assertGotoTargets(cells);
  return { lang, version, dependencies: optional(root, "dependencies"), cells };
}

/** Validate, then project the workflow. Comment markers stay out of cell source. */
export async function loadWorkflow(path: string): Promise<Workflow> {
  const document = await openValidated(path);
  try {
    return workflowFrom(document.root);
  } finally {
    document.dispose();
  }
}
