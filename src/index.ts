import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { transformWorkflow } from "./model-transform.js";
import type { StructureIssue } from "./structure-validate.js";
import { snapshotInputValues, type InputValues } from "./runtime/input-output.js";
import { runWithoutRuntimeContext } from "./runtime/runtime-binding.js";
import { parseXml, XmlParseError } from "./xml-parse.js";
import {
  buildWorkflowArtifact,
  type WorkflowArtifact,
} from "./workflow-artifact.js";
import { CancellationError } from "./runtime/cancellation.js";
import {
  createTrace,
  type ObservationOptions,
  type Trace,
} from "./runtime/observability.js";

export type { WorkflowEvent } from "./runtime/observability.js";
export type { InputValues };
export type { WorkflowArtifact };
export { CancellationError, XmlParseError };

export type WorkflowRunOptions = ObservationOptions & {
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
  const path = resolve(entryPath);
  const signal = options.signal;
  return runWithoutRuntimeContext(async () => {
    const trace = createTrace(path, options);
    try {
      const input = snapshotInputValues(supplied);
      const loaded = await import(pathToFileURL(path).href);
      if (typeof loaded.default !== "function") {
        throw new Error("Workflow entry default export must be a function");
      }

      const run = loaded.default as (
        supplied: InputValues,
        options: { signal?: AbortSignal; trace?: Trace },
      ) => Promise<unknown>;
      const result = await run(input, {
        ...(signal && { signal }),
        ...(trace && { trace }),
      });
      trace?.finish({ status: "completed", result });
      return result;
    } catch (error) {
      trace?.finish({ status: "failed", error });
      throw error;
    } finally {
      if (trace) await trace.flush();
    }
  });
}
