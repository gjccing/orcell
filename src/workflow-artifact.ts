import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkflowNode } from "./core-model.js";
import type { ExternalStepModuleReference } from "./workflow-generator.js";
import { generateWorkflow } from "./workflow-generator.js";

export type WorkflowArtifact = {
  readonly sourcePath: string;
  readonly directory: string;
  readonly entryPath: string;
  readonly entryUrl: string;
};

const ENTRY_FILENAME = "workflow.gen.mjs";
const GENERATED_RUNTIME_URL = new URL("./generated-runtime.js", import.meta.url)
  .href;
const MODULE_RESOLUTION_URL = new URL("./module-resolution.js", import.meta.url)
  .href;

export function generateArtifact(workflow: WorkflowNode) {
  return generateWorkflow(workflow, {
    runtimeModuleSpecifier: GENERATED_RUNTIME_URL,
    resolveExternalStepModule,
  });
}

export async function buildWorkflowArtifact(
  workflow: WorkflowNode,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  const sourceUrl = toWorkflowSourceUrl(workflow.sourcePath);
  const generated = generateArtifact(workflow);

  const parentDirectory = resolve(outputDirectory);
  await mkdir(parentDirectory, { recursive: true });
  const directory = await mkdtemp(join(parentDirectory, "artifact-"));

  try {
    const entryPath = resolve(directory, ENTRY_FILENAME);
    const entryUrl = pathToFileURL(entryPath).href;
    await writeFile(
      entryPath,
      attachArtifactRegistration(generated.entrySource, sourceUrl, workflow.inputs.map(i => i.name)),
    );

    return {
      sourcePath: workflow.sourcePath,
      directory,
      entryPath,
      entryUrl,
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export function resolveExternalStepModule(
  reference: ExternalStepModuleReference,
): string {
  const { src } = reference;
  // Explicit filesystem paths retain literal # and % characters. Leave package
  // specifiers and URLs intact for Node and the host's loaders at execution.
  if (isAbsolute(src)) return pathToFileURL(src).href;
  if (/^\.{1,2}(?:[\\/]|$)/.test(src)) {
    return src.replaceAll("%", "%25").replaceAll("#", "%23");
  }
  return src;
}

function toWorkflowSourceUrl(sourcePath: string): string {
  return pathToFileURL(resolve(sourcePath)).href;
}

function attachArtifactRegistration(
  entrySource: string,
  sourceUrl: string,
  inputNames: string[],
): string {
  // Entrypoint expressions resolve imports relative to the XML source.
  return `import { isMain, registerGeneratedModules } from ${JSON.stringify(MODULE_RESOLUTION_URL)};
registerGeneratedModules(${JSON.stringify(sourceUrl)}, [import.meta.url]);
${entrySource}
if (isMain(import.meta)) {
  const { runCli } = await import(${JSON.stringify(new URL("./cli.js", import.meta.url).href)});
  await runCli({ url: import.meta.url, names: ${JSON.stringify(inputNames)}, run: runWorkflow });
}
`;
}
