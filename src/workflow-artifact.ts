import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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
    const inlinePaths: string[] = [];

    for (const module of generated.modules.modules) {
      if (module.kind !== "inline") {
        continue;
      }

      const filePath = resolve(directory, ...module.filePath.split("/"));
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, module.source);
      inlinePaths.push(module.filePath);
    }

    await writeFile(
      entryPath,
      attachArtifactRegistration(generated.entrySource, sourceUrl, inlinePaths),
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

function resolveExternalStepModule(
  reference: ExternalStepModuleReference,
): string {
  if (reference.src.startsWith("file:")) {
    return reference.src;
  }

  return pathToFileURL(resolve(dirname(reference.sourcePath), reference.src))
    .href;
}

function toWorkflowSourceUrl(sourcePath: string): string {
  return pathToFileURL(resolve(sourcePath)).href;
}

function attachArtifactRegistration(
  entrySource: string,
  sourceUrl: string,
  inlinePaths: readonly string[],
): string {
  // Derive the same URLs as the generated module declarations at load time.
  return `import { registerGeneratedModules } from ${JSON.stringify(MODULE_RESOLUTION_URL)};
registerGeneratedModules(${JSON.stringify(sourceUrl)}, [
  import.meta.url,
  ...${JSON.stringify(inlinePaths)}.map(path => new URL(path, import.meta.url).href),
]);
${entrySource}`;
}
