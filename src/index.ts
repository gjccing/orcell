import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { transformWorkflow } from "./model-transform.js";
import type { StructureIssue } from "./structure-validate.js";
import { snapshotInputValues, type InputValues } from "./runtime/input-output.js";
import { runWithoutRuntimeContext } from "./runtime/runtime-binding.js";
import { parseXml } from "./xml-parse.js";
import {
  buildWorkflowArtifact,
  type WorkflowArtifact,
} from "./workflow-artifact.js";
import { CancellationError } from "./runtime/cancellation.js";
import { XmlParseError } from "./xml-parse.js";

export type { InputValues };
export type { WorkflowArtifact };
export { CancellationError, XmlParseError };

export type WorkflowRunOptions = {
  signal?: AbortSignal;
};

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

export async function buildWorkflow(
  sourcePath: string,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  const absoluteSourcePath = resolve(sourcePath);
  const xml = await readFile(absoluteSourcePath, "utf8");
  const document = parseXml(xml);
  const transformed = transformWorkflow(document, absoluteSourcePath);
  if (!transformed.ok) {
    throw new WorkflowStructureError(absoluteSourcePath, transformed.issues);
  }

  return buildWorkflowArtifact(transformed.model, outputDirectory);
}

export async function runWorkflow(
  entryPath: string,
  supplied: InputValues = {},
  options: WorkflowRunOptions = {},
): Promise<unknown> {
  const isolatedSupplied = snapshotInputValues(supplied);
  const signal = options.signal;
  const entryUrl = pathToFileURL(resolve(entryPath)).href;
  return runWithoutRuntimeContext(async () => {
    const loaded = await import(entryUrl);
    if (typeof loaded.default !== "function") {
      throw new Error("Workflow entry default export must be a function");
    }

    const run = loaded.default as (
      supplied: InputValues,
      options: WorkflowRunOptions,
    ) => Promise<unknown>;
    return run(isolatedSupplied, signal === undefined ? {} : { signal });
  });
}
