// Build-time seed. Internal workflows only reference package-local JS and XML.
// Reuse the normal parser, structure checks, graph walk and emitter. Do not
// register XML parents: output lives next to the compiled step modules.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { readSource, parse, validateStructure, transform } from "../dist/compiler/steps/source.js";
import { walkDefinitions } from "../dist/compiler/steps/program.js";
import { generateWorkflow } from "../dist/compiler/steps/workflow-generator.js";

async function load(sourcePath) {
  const source = await readSource({ sourcePath });
  const input = { path: source.path, document: parse(source) };
  validateStructure(input);
  return transform(input);
}

const local = (parent, file) => relative(parent, file).split(sep).join("/");
const compiled = new Map();
for (const entry of ["compiler/load", "compiler/emit", "compiler/build", "compiler/validate"]) {
  const root = await load(resolve("src", entry + ".xml"));
  const files = [];
  for (const { workflow, links } of await walkDefinitions(root, load)) {
    const child = workflow !== root;
    const sourcePath = local("src", workflow.sourcePath);
    const file = sourcePath.replace(/\.xml$/, child ? ".child.mjs" : ".gen.mjs");
    const parent = dirname(file);
    const targets = new Map([...links].map(([step, name]) =>
      [step, local(parent, files.find(f => f.name === name).file)]));
    if (!compiled.has(file)) {
      const generated = generateWorkflow({ ...workflow, sourcePath }, {
        runtimeModuleSpecifier: local(parent, "generated-runtime.js"),
        resolveExternalStepModule: step => step.src,
        links: targets, child,
        children: new Map(files.map(f => [local(parent, f.file), compiled.get(f.file)])),
      });
      await mkdir(resolve("dist", parent), { recursive: true });
      await writeFile(resolve("dist", file), generated.entrySource);
      compiled.set(file, generated);
    }
    files.push({ file, name: `child-${files.length}.gen.mjs` });
  }
}
