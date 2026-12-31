import { deserialize, serialize } from "node:v8";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { WorkflowNode } from "../../language/model.js";
import { transformWorkflow, transformWorkflowNode } from "../../language/transform.js";
import { validateWorkflowStructure, type StructureIssue } from "../../language/semantics.js";
import { parseXml, type XmlDocument } from "../../language/xml.js";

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

// A graph traversal needs the current child model before it can continue.
export async function readModel(sourcePath: string): Promise<WorkflowNode> {
  const { path, xml } = await readSource({ sourcePath });
  const result = transformWorkflow(parseXml(xml), path);
  if (!result.ok) throw new WorkflowStructureError(path, result.issues);
  return result.model;
}

export function parse({ xml }: { xml: string }) {
  // The immutable parse tree fans out to two consumers. Copy its bytes
  // through the kernel instead of rewalking every XML node at each boundary.
  return serialize(parseXml(xml));
}

type Source = { document: Uint8Array; path: string };

export function validateStructure({ document, path }: Source) {
  const result = validateWorkflowStructure(deserialize(document));
  if (!result.ok) throw new WorkflowStructureError(path, result.issues);
}

export function transform({ document, path }: Source) {
  return packModel(transformWorkflowNode((deserialize(document) as XmlDocument).root, path));
}

// Only declaration order and contract labels are needed outside the graph.
export function packModel(workflow: WorkflowNode) {
  const inputs = workflow.inputs.map(({ name, schema, location }) => ({ name, schema, location }));
  return { inputs, encoded: serialize(workflow) };
}
