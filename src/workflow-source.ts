import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse } from "acorn";
import type { WorkflowNode } from "./core-model.js";
import { transformWorkflow } from "./model-transform.js";
import type { StructureIssue } from "./structure-validate.js";
import { generateArtifact } from "./workflow-artifact.js";
import { parseXml } from "./xml-parse.js";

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

export async function loadWorkflow(sourcePath: string): Promise<WorkflowNode> {
  const absoluteSourcePath = resolve(sourcePath);
  const xml = await readFile(absoluteSourcePath, "utf8");
  const document = parseXml(xml);
  const transformed = transformWorkflow(document, absoluteSourcePath);
  if (!transformed.ok) {
    throw new WorkflowStructureError(absoluteSourcePath, transformed.issues);
  }

  return transformed.model;
}

/** Static validation only. Never import steps or write an artifact. */
export async function validateWorkflow(sourcePath: string): Promise<void> {
  const generated = generateArtifact(await loadWorkflow(sourcePath));
  for (const module of generated.modules.modules) {
    if (module.kind !== "inline") continue;
    try {
      parse(module.source, { ecmaVersion: "latest", sourceType: "module" });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new SyntaxError(`Step ${module.id ?? module.filePath}: ${detail}`, { cause: error });
    }
  }
}
