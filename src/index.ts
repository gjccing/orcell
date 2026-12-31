import type { InputValues } from "./runtime/input-output.js";
import { loadWorkflow } from "./workflow-source.js";
import { buildWorkflowArtifact, type WorkflowArtifact } from "./workflow-artifact.js";
import { startEntry, type RunHandle, type WorkflowStartOptions } from "./workflow-run.js";

export { runWorkflow, type RunHandle, type WorkflowRunOptions, type WorkflowStartOptions } from "./workflow-run.js";
export { CancellationError } from "./runtime/cancellation.js";
export { XmlParseError } from "./language/xml.js";
export { validateWorkflow, WorkflowStructureError } from "./workflow-source.js";
export type { WorkflowEvent } from "./runtime/observability.js";
export type { InputValues };
export type { WorkflowArtifact };

export async function buildWorkflow(
  sourcePath: string,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  return buildWorkflowArtifact(await loadWorkflow(sourcePath), outputDirectory);
}

export function startWorkflow(
  entryPath: string,
  supplied: InputValues = {},
  options: WorkflowStartOptions = {},
): RunHandle {
  return startEntry(entryPath, supplied, options);
}
