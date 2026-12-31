import type { WorkflowNode } from "../language/model.js";
import { runInternal } from "../kernel/bootstrap.js";
import type { WorkflowArtifact } from "./steps/artifact.js";

export type { WorkflowArtifact };

export function loadWorkflow(sourcePath: string): Promise<WorkflowNode> {
  return runInternal(new URL("./load.gen.mjs", import.meta.url), { sourcePath });
}

export function validateWorkflow(
  sourcePath: string,
  { resources = false }: { resources?: boolean } = {},
): Promise<void> {
  return runInternal(new URL("./validate.gen.mjs", import.meta.url), { sourcePath, resources });
}

export function buildWorkflow(
  sourcePath: string,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  return runInternal(new URL("./build.gen.mjs", import.meta.url), { sourcePath, outputDirectory });
}

export function buildWorkflowArtifact(
  workflow: WorkflowNode,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  return runInternal(new URL("./emit.gen.mjs", import.meta.url), { workflow, outputDirectory });
}
