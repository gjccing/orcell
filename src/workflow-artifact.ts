import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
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

export async function buildWorkflowArtifact(
  workflow: WorkflowNode,
  outputDirectory: string,
): Promise<WorkflowArtifact> {
  const sourceUrl = toWorkflowSourceUrl(workflow.sourcePath);
  const generated = generateWorkflow(workflow, {
    runtimeModuleSpecifier: GENERATED_RUNTIME_URL,
    resolveExternalStepModule,
  });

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
      inlinePaths.push(filePath);
    }

    const moduleUrls = [
      ...(await generatedModuleUrls(entryPath, directory)),
      ...(
        await Promise.all(
          inlinePaths.map((filePath) => generatedModuleUrls(filePath)),
        )
      ).flat(),
    ];

    await writeFile(
      entryPath,
      attachArtifactRegistration(
        generated.entrySource,
        sourceUrl,
        moduleUrls,
      ),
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

  if (isAbsolute(reference.src)) {
    return pathToFileURL(reference.src).href;
  }

  return new URL(reference.src, toWorkflowSourceUrl(reference.sourcePath)).href;
}

function toWorkflowSourceUrl(sourcePath: string): string {
  return pathToFileURL(resolve(sourcePath)).href;
}

async function generatedModuleUrls(
  filePath: string,
  directory?: string,
): Promise<string[]> {
  const urls = new Set<string>([pathToFileURL(filePath).href]);
  try {
    urls.add(pathToFileURL(await realpath(filePath)).href);
  } catch {
    if (directory !== undefined) {
      urls.add(
        pathToFileURL(join(await realpath(directory), ENTRY_FILENAME)).href,
      );
    }
  }
  return [...urls];
}

function attachArtifactRegistration(
  entrySource: string,
  sourceUrl: string,
  moduleUrls: readonly string[],
): string {
  const importEnd = entrySource.indexOf(";\n");
  if (importEnd === -1) {
    throw new Error("Generated entry module is missing its runtime import");
  }

  const registrationImport = `import { registerGeneratedModules } from ${JSON.stringify(MODULE_RESOLUTION_URL)};\n`;
  const registrationCall = `registerGeneratedModules(${JSON.stringify(sourceUrl)}, ${JSON.stringify(moduleUrls)});\n`;
  const head = entrySource.slice(0, importEnd + 2);
  const tail = entrySource.slice(importEnd + 2);

  return `${registrationImport}${head}\n${registrationCall}${tail}`;
}
