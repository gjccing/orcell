import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { transformWorkflowNode } from "../../language/transform.js";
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

export function parse({ xml }: { xml: string }) {
  return parseXml(xml);
}

type Source = { document: XmlDocument; path: string };

export function validateStructure({ document, path }: Source) {
  const result = validateWorkflowStructure(document);
  if (!result.ok) throw new WorkflowStructureError(path, result.issues);
}

export function transform({ document, path }: Source) {
  return transformWorkflowNode(document.root, path);
}
