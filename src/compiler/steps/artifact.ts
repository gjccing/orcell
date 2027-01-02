import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { bindingLabel } from "../../kernel/data-contract.js";
import type { WorkflowNode } from "../../language/model.js";
import type { ModuleSource } from "./program.js";

export type WorkflowArtifact = {
  readonly sourcePath: string;
  readonly directory: string;
  readonly entryPath: string;
  readonly entryUrl: string;
};

const ENTRY_FILENAME = "workflow.gen.mjs";
const MODULE_RESOLUTION_URL = new URL("../../module-resolution.js", import.meta.url)
  .href;

export async function writeArtifact({
  inputs, program: { entry, children, schemas }, outputDirectory,
}: {
  inputs: WorkflowNode["inputs"];
  program: { entry: ModuleSource; children: Map<string, ModuleSource>; schemas: Map<string, string> };
  outputDirectory: string;
}): Promise<WorkflowArtifact> {
  const parentDirectory = resolve(outputDirectory);
  await mkdir(parentDirectory, { recursive: true });
  const directory = await mkdtemp(join(parentDirectory, "artifact-"));

  try {
    const entryPath = resolve(directory, ENTRY_FILENAME);
    const entryUrl = pathToFileURL(entryPath).href;
    const contractedInputs = inputs.filter(input => input.schema !== undefined);
    if (contractedInputs.length) {
      const labels = contractedInputs.map(input => [input.name, bindingLabel(input.location?.sourcePath ?? entry.sourcePath, "input", input)]);
      await writeFile(entryPath + ".inputs.json", JSON.stringify(labels));
    }
    for (const [digest, module] of schemas) {
      await writeFile(join(directory, `schema-${digest}.gen.mjs`), module);
    }
    for (const [file, child] of children) await writeModule(directory, file, child);
    await writeModule(directory, ENTRY_FILENAME, entry, inputs.map(i => i.name));

    return {
      sourcePath: entry.sourcePath,
      directory,
      entryPath,
      entryUrl,
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function writeModule(directory: string, file: string, module: ModuleSource, inputNames?: string[]) {
  for (const [name, origin] of module.origins ?? []) {
    await writeFile(join(directory, name), attachArtifactRegistration(origin));
  }
  await writeFile(join(directory, file), attachArtifactRegistration(module, inputNames));
}

function attachArtifactRegistration(
  { sourcePath, entrySource }: ModuleSource,
  inputNames?: string[],
): string {
  // Static links resolve before evaluation. Later dynamic imports use this XML parent.
  const sourceUrl = pathToFileURL(resolve(sourcePath)).href;
  const module = `import { isMain, registerGeneratedModules } from ${JSON.stringify(MODULE_RESOLUTION_URL)};
registerGeneratedModules(${JSON.stringify(sourceUrl)}, [import.meta.url]);
${entrySource}`;
  if (!inputNames) return module;
  return `${module}
if (isMain(import.meta)) {
  const { runCli } = await import(${JSON.stringify(new URL("../../cli.js", import.meta.url).href)});
  await runCli({ url: import.meta.url, names: ${JSON.stringify(inputNames)}, run: runWorkflow });
}
`;
}
