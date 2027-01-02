import type { InputValues } from "./kernel/input-output.js";
import type { WorkflowArtifact } from "./compiler/steps/artifact.js";
import { startEntry, type RunHandle, type WorkflowStartOptions } from "./workflow-run.js";

export { runWorkflow, type RunHandle, type WorkflowRunOptions, type WorkflowStartOptions } from "./workflow-run.js";
export { CancellationError } from "./kernel/cancellation.js";
export { XmlParseError } from "./language/xml.js";
export { buildWorkflow, validateWorkflow } from "./compiler/index.js";
export { WorkflowStructureError } from "./compiler/steps/source.js";
export type { WorkflowEvent } from "./kernel/observability.js";
export type { InputValues };
export type { WorkflowArtifact };

export function startWorkflow(
  entryPath: string,
  supplied: InputValues = {},
  options: WorkflowStartOptions = {},
): RunHandle {
  return startEntry(entryPath, supplied, options);
}

export type {
  AttributeExtension, AttributeTransformer, ExtensionAttribute, ExtensionChild, ExtensionModule,
  ExtensionNode, ExtensionSource, TagTransformer,
} from "./compiler/extension-api.js";
