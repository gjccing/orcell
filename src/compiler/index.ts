import { deserialize } from "node:v8";
import { resolve } from "node:path";
import type { WorkflowNode } from "../language/model.js";
import { runInternal } from "../kernel/bootstrap.js";
import { packModel } from "./steps/source.js";
import type { WorkflowArtifact } from "./steps/artifact.js";

export type { WorkflowArtifact };

export async function loadWorkflow(sourcePath: string): Promise<WorkflowNode> {
  const model = await runInternal<ReturnType<typeof packModel>>(new URL("./load.gen.mjs", import.meta.url), { sourcePath });
  return deserialize(model.encoded);
}

export async function validateWorkflow(
  sourcePath: string,
  { resources = false }: { resources?: boolean } = {},
): Promise<void> {
  return runInternal(new URL("./validate.gen.mjs", import.meta.url), { sourcePath: resolve(sourcePath), resources });
}

export async function buildWorkflow(
  sourcePath: string,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  return runInternal(new URL("./build.gen.mjs", import.meta.url), { sourcePath: resolve(sourcePath), outputDirectory });
}

export async function buildWorkflowArtifact(
  workflow: WorkflowNode,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  return runInternal(new URL("./emit.gen.mjs", import.meta.url), { workflow: packModel(workflow), outputDirectory });
}
