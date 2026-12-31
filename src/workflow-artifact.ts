import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkflowNode } from "./core-model.js";
import { compileProgram } from "./workflow-source.js";

export type WorkflowArtifact = {
  readonly sourcePath: string;
  readonly directory: string;
  readonly entryPath: string;
  readonly entryUrl: string;
};

const ENTRY_FILENAME = "workflow.gen.mjs";
const MODULE_RESOLUTION_URL = new URL("./module-resolution.js", import.meta.url)
  .href;

export async function buildWorkflowArtifact(
  workflow: WorkflowNode,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  const sourceUrl = toWorkflowSourceUrl(workflow.sourcePath);
  const { entry: generated } = await compileProgram(workflow);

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
