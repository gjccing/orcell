import { serialize } from "node:v8";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runWithoutRuntimeContext } from "../../kernel/runtime-binding.js";
import type { ExternalScopeNode, WorkflowNode } from "../../language/model.js";
import { transformWorkflowNode } from "../../language/transform.js";
import { validateExpansionSource, validateWorkflowStructure, type StructureIssue } from "../../language/semantics.js";
import { collectImports, expandExtensions } from "./extensions.js";
import { composeSlots, type SlotFills } from "./slots.js";
import { parseXml, type XmlElement } from "../../language/xml.js";

export class WorkflowStructureError extends Error {
  readonly sourcePath: string;
  readonly issues: readonly StructureIssue[];

  constructor(sourcePath: string, issues: readonly StructureIssue[]) {
    super(`Workflow structure validation failed: ${sourcePath}`);
    this.name = "WorkflowStructureError";
    this.sourcePath = sourcePath;
    this.issues = issues;
  }
}

export async function readSource({ sourcePath }: { sourcePath: string }) {
  const path = resolve(sourcePath);
  return { path, xml: await readFile(path, "utf8") };
}

// Fills are compiler data keyed by call site, outside the Core model.
export type LoadedDefinition = { workflow: WorkflowNode; calls?: Map<ExternalScopeNode, SlotFills>; composed?: boolean };

export async function readModel(sourcePath: string, fills?: SlotFills): Promise<LoadedDefinition> {
  const { path, xml } = await readSource({ sourcePath });
  return compileDocument(path, xml, fills);
}

async function compileDocument(path: string, xml: string, fills?: SlotFills): Promise<LoadedDefinition> {
  const document = parseXml(xml);
  const pending = new Map<XmlElement, SlotFills>();
  const imports = collectImports(document.root);
  let expanded = document.root;
  if (imports.length) {
    const issues = validateExpansionSource(document);
    if (issues.length) throw new WorkflowStructureError(path, issues);
    expanded = await runWithoutRuntimeContext(() => expandExtensions(document.root, path, imports));
  }
  const root = composeSlots(expanded, path, fills, pending);
  const result = validateWorkflowStructure({
    ...document, root, children: document.children.map(node => node === document.root ? root : node),
  });
  if (!result.ok) throw new WorkflowStructureError(path, result.issues);

  const calls = new Map<ExternalScopeNode, SlotFills>();
  const workflow = transformWorkflowNode(root, path, (scope, node) => {
    const args = pending.get(node);
    if (args) calls.set(scope, args);
  });
  return { workflow, calls, composed: fills !== undefined || expanded !== document.root };
}

export async function loadModel({ path, xml }: { path: string; xml: string }) {
  const definition = await compileDocument(path, xml);
  return packModel(definition.workflow, definition);
}

// Only declaration order and contract labels are needed outside the graph.
export function packModel(workflow: WorkflowNode, definition: Omit<LoadedDefinition, "workflow"> = {}) {
  const inputs = workflow.inputs.map(({ name, schema, location }) => ({ name, schema, location }));
  return { inputs, encoded: serialize({ ...definition, workflow } satisfies LoadedDefinition) };
}
