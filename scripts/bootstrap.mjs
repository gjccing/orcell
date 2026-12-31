// Seed the package after tsc. The normal parser, graph walk and emitter need
// no running Orcell. Package steps live next to the emitted workflows, so
// neither host resolution hooks nor machine-specific source URLs are needed.
import { deserialize } from "node:v8";
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { readSource, parse, validateStructure, transform } from "../dist/compiler/steps/source.js";
import { walkDefinitions } from "../dist/compiler/steps/program.js";
import { generateWorkflow } from "../dist/compiler/steps/workflow-generator.js";

const local = (parent, file) => relative(parent, file).split(sep).join("/");
const models = new Map();
const compiled = new Map();

async function load(sourcePath) {
  if (!models.has(sourcePath)) {
    const path = local("src", sourcePath);
    if (path.startsWith("../") || isAbsolute(path)) throw Error(`Non-package workflow: ${path}`);
    const source = await readSource({ sourcePath });
    const input = { path: source.path, document: parse(source) };
    validateStructure(input);
    models.set(sourcePath, deserialize(transform(input).encoded));
  }
  return models.get(sourcePath);
}

async function emit(entry) {
  const root = await load(resolve("src", entry + ".xml"));
  const files = new Map();
  async function generate({ file, workflow, links }) {
    const child = workflow !== root;
    const sourcePath = local("src", workflow.sourcePath);
    const output = sourcePath.replace(/\.xml$/, child ? ".child.mjs" : ".gen.mjs");
    const parent = dirname(output);
    if (!compiled.has(output)) {
      const generated = generateWorkflow({ ...workflow, sourcePath }, {
        runtimeModuleSpecifier: local(parent, "generated-runtime.js"),
        resolveExternalStepModule: step => step.src,
        links: new Map([...links].map(([step, name]) => [step, local(parent, files.get(name))])),
        child,
        children: new Map([...files.values()].map(f => [local(parent, f), compiled.get(f)])),
      });
      for (const { src } of generated.modules.modules) {
        const step = local("dist", resolve("dist", parent, src));
        if (!/^\.{1,2}\//.test(src) || step.startsWith("../")) throw Error(`Non-package step: ${src}`);
        await access(resolve("dist", step));
      }
      await mkdir(resolve("dist", parent), { recursive: true });
      await writeFile(resolve("dist", output), generated.entrySource);
      compiled.set(output, generated);
    }
    files.set(file, output);
  }
  await generate(await walkDefinitions(root, load, generate));
}

for (const entry of [
  "compiler/load", "compiler/generate", "compiler/emit", "compiler/build", "compiler/validate",
  "observability/replay",
  "cli/build", "cli/validate", "cli/exec", "cli/status",
]) {
  await emit(entry);
}
