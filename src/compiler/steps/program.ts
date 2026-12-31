import { access, constants, realpath, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ExecutableNode, InputDefinition, OutputDefinition, ScopeNode, StepNode, WorkflowNode } from "../../language/model.js";
import { resolveFromWorkflow } from "../../module-resolution.js";
import { loadWorkflow } from "../index.js";
import { WorkflowStructureError } from "./source.js";
import { generateWorkflow, type ExternalStepModuleReference, type GeneratedWorkflow } from "./workflow-generator.js";
import { XmlParseError, type SourceLocation } from "../../language/xml.js";

function* references(children: ExecutableNode[]): Generator<StepNode> {
  for (const child of children) {
    if (child.kind === "scope") yield* references(child.children);
    else if (child.source.kind === "workflow") yield child;
  }
}

function* dataBindings(
  node: WorkflowNode | ScopeNode | StepNode,
): Generator<InputDefinition | OutputDefinition> {
  yield* node.inputs;
  if (node.kind === "step") return;
  yield* node.outputs;
  for (const child of node.children) yield* dataBindings(child);
}

function schemaPath(src: string, sourcePath: string) {
  if (/^file:/i.test(src)) return fileURLToPath(new URL(src));
  if (isAbsolute(src) || /^\.{1,2}[\\/]/.test(src)) return resolve(dirname(sourcePath), src);
  throw new Error("Expected an explicit local schema path or file URL");
}

function at(location?: SourceLocation) {
  return location ? `:${location.line}:${location.column}` : "";
}

function diagnostic(error: unknown) {
  if (error instanceof WorkflowStructureError) {
    return error.issues.map(i => `${at(i.location)}: ${i.message}`).join("\n");
  }
  const location = error instanceof XmlParseError ? at(error.location) : "";
  return `${location}: ${error instanceof Error ? error.message : String(error)}`;
}

// Each link map travels in the same structured clone as its model. Its keys
// are the actual step objects, even when two XML references share a target.
type Definition = { file: string; workflow: WorkflowNode; links: Map<StepNode, string>; via: string };

export async function resolveDependencies({ root }: { root: WorkflowNode }) {
  return walkDefinitions(root, loadWorkflow);
}

export async function walkDefinitions(root: WorkflowNode, load: typeof loadWorkflow) {
  const definitions: Definition[] = [];
  type Dependency = { canonical: string; file: string; children: Dependency[] };
  const completed = new Map<string, Dependency>();
  const active = new Set<string>();

  // A previously compiled subtree can contain a symlink to a new caller.
  function checkCached(node: Dependency, visited: Set<Dependency>, path: string[]) {
    if (active.has(node.canonical)) {
      throw new Error(`Circular workflow reference: ${[...active, ...path, node.canonical].join(" -> ")}`);
    }
    if (visited.has(node)) return;
    visited.add(node);
    path.push(node.canonical);
    for (const child of node.children) checkCached(child, visited, path);
    path.pop();
  }

  async function visit(workflow: WorkflowNode, dependencies: Dependency[], via: string) {
    const links = new Map<StepNode, string>();
    for (const step of references(workflow.children)) {
      if (workflow === root && !active.size) active.add(await realpath(root.sourcePath));
      let target = step.source.src;
      try {
        target = /^file:/i.test(target) ? resolve(fileURLToPath(new URL(target)))
          : resolve(dirname(workflow.sourcePath), target);
        const canonical = await realpath(target);
        if (active.has(canonical)) {
          throw new Error(`Circular workflow reference: ${[...active, canonical].join(" -> ")}`);
        }
        let dependency = completed.get(target);
        if (dependency) {
          checkCached(dependency, new Set(), []);
        } else {
          if (!(await stat(target)).isFile()) {
            throw new Error("Workflow source is not a regular file");
          }
          active.add(canonical);
          const nested: Dependency[] = [];
          const caller = workflow.sourcePath + at(step.location) + " -> ";
          await visit(await load(target), nested, via + caller);
          active.delete(canonical);
          const file = definitions.at(-1)!.file;
          dependency = { file, canonical, children: nested };
          completed.set(target, dependency);
        }
        links.set(step, dependency.file);
        dependencies.push(dependency);
      } catch (cause) {
        throw new Error(`${workflow.sourcePath}${at(step.location)} -> ${target}${diagnostic(cause)}`, { cause });
      }
    }
    const file = workflow === root ? "workflow.gen.mjs" : `child-${definitions.length}.gen.mjs`;
    definitions.push({ file, workflow, links, via });
  }
  await visit(root, [], "");
  return definitions;
}

export async function resolveSchemas({ definitions }: { definitions: Definition[] }) {
  const schemaCache = new Map<string, string>();
  const schemas = new Map<string, string>();
  const bindings = [];
  for (const { workflow, via } of definitions) {
    const contracts = new Map<string, string>();
    for (const binding of dataBindings(workflow)) {
      const src = binding.schema;
      if (src === undefined || contracts.has(src)) continue;
      try {
        // Resolve at the logical XML parent first. A schema has no external
        // dependencies, so aliases of that file can share preparation.
        const path = await realpath(schemaPath(src, workflow.sourcePath));
        let digest = schemaCache.get(path);
        if (!digest) {
          const { compileSchema } = await import("./schema-compiler.js");
          const compiled = await compileSchema(path);
          digest = compiled.digest;
          schemas.set(digest, compiled.module);
          schemaCache.set(path, digest);
        }
        contracts.set(src, digest);
      } catch (cause) {
        throw new Error(`${via}${workflow.sourcePath}${at(binding.location)} schema ${src}${diagnostic(cause)}`, { cause });
      }
    }
    bindings.push(contracts);
  }
  return { bindings, schemas };
}

type Contracts = Awaited<ReturnType<typeof resolveSchemas>>;
export type Program = {
  entry: GeneratedWorkflow;
  children: Map<string, GeneratedWorkflow>;
  schemas: Map<string, string>;
};

export function generate({ definitions, contracts }: {
  definitions: Definition[]; contracts: Contracts;
}): Program {
  const children = new Map<string, GeneratedWorkflow>();
  for (const [index, { file, workflow, links, via }] of definitions.entries()) {
    const child = index < definitions.length - 1;
    try {
      const generated = generateWorkflow(workflow, {
        runtimeModuleSpecifier: new URL("../../generated-runtime.js", import.meta.url).href,
        resolveExternalStepModule,
        contracts: contracts.bindings[index],
        links, children, child,
      });
      if (!child) return { entry: generated, children, schemas: contracts.schemas };
      children.set(file, generated);
    } catch (cause) {
      if (!via) throw cause;
      throw new Error(via + workflow.sourcePath + diagnostic(cause), { cause });
    }
  }
  throw new Error("Missing workflow root");
}

export async function validateResources({ definitions, program, resources }: {
  definitions: Definition[]; program: Program; resources: boolean;
}) {
  if (!resources) return;
  for (const [index, generated] of [...program.children.values(), program.entry].entries()) {
    try {
      await checkResources(generated);
    } catch (cause) {
      const { via, workflow } = definitions[index];
      if (!via) throw cause;
      throw new Error(via + workflow.sourcePath + diagnostic(cause), { cause });
    }
  }
}

function resolveExternalStepModule(
  reference: ExternalStepModuleReference,
): string {
  const { src } = reference;
  if (isAbsolute(src)) return pathToFileURL(src).href;
  if (/^\.{1,2}(?:[\\/]|$)/.test(src)) {
    // Keep the specifier relative for host loaders, escaping literal filename
    // characters that URL resolution would interpret or strip.
    return src.replace(/[%?#\s]/gu, encodeURIComponent);
  }
  return src;
}

async function checkResources({ modules }: GeneratedWorkflow) {
  for (const step of modules.modules) {
    const url = resolveFromWorkflow(resolveExternalStepModule(step), step.sourcePath);
    if (isBuiltin(url)) continue;
    if (url.startsWith("node:")) throw new Error(`Unknown Node.js built-in: ${url}`);
    if (!url.startsWith("file:")) {
      throw new Error(`Cannot statically verify Step resource ${step.src} resolved to ${url}`);
    }
    const path = fileURLToPath(url);
    if (!(await stat(path)).isFile()) {
      throw new Error(`Step resource is not a regular file: ${path}`);
    }
    await access(path, constants.R_OK);
  }
}
