import { access, constants, readFile, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { WorkflowNode } from "./core-model.js";
import { resolveFromWorkflow } from "./module-resolution.js";
import { transformWorkflow } from "./model-transform.js";
import type { StructureIssue } from "./structure-validate.js";
import { generateArtifact, resolveExternalStepModule } from "./workflow-artifact.js";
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

/** Static by default. Neither mode imports steps or writes an artifact. */
export async function validateWorkflow(
  sourcePath: string,
  { resources = false }: { resources?: boolean } = {},
): Promise<void> {
  const { modules } = generateArtifact(await loadWorkflow(sourcePath));
  if (!resources) return;

  for (const step of modules.modules) {
    const url = resolveFromWorkflow(resolveExternalStepModule(step), step.sourcePath);
    if (isBuiltin(url)) continue;
    if (url.startsWith("node:")) throw new Error(`Unknown Node.js built-in: ${url}`);
    if (!url.startsWith("file:")) {
      throw new Error(`Cannot statically verify Step resource ${step.src} resolved to ${url}`);
    }
    const path = fileURLToPath(url);
    if (!(await stat(path)).isFile()) {
      throw new Error(`Step resource is not a regular file: ${path}`);
    }
    await access(path, constants.R_OK);
  }
}
