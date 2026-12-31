import type { WorkflowNode } from "../src/language/model.js";
import {
  buildWorkflowArtifact,
  type WorkflowArtifact,
} from "../src/workflow-artifact.js";

const workflow: WorkflowNode = {
  kind: "workflow",
  sourcePath: "calculate.xml",
  inputs: [],
  children: [],
  outputs: [],
};

const pending: Promise<WorkflowArtifact> = buildWorkflowArtifact(
  workflow,
  "/tmp/orcell-artifacts",
);
void pending;

declare const artifact: WorkflowArtifact;
const sourcePath: string = artifact.sourcePath;
const directory: string = artifact.directory;
const entryPath: string = artifact.entryPath;
const entryUrl: string = artifact.entryUrl;
void sourcePath;
void directory;
void entryPath;
void entryUrl;

// @ts-expect-error buildWorkflowArtifact requires a WorkflowNode
buildWorkflowArtifact({}, "/tmp/orcell-artifacts");

// @ts-expect-error buildWorkflowArtifact requires an output directory
buildWorkflowArtifact(workflow);

// @ts-expect-error WorkflowArtifact requires entryUrl
const missingUrl: WorkflowArtifact = {
  sourcePath: "calculate.xml",
  directory: "/tmp/artifact",
  entryPath: "/tmp/artifact/workflow.gen.mjs",
};
void missingUrl;
