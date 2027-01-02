import { deserialize, serialize } from "node:v8";
import { access, constants, realpath, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ExecutableNode, InputDefinition, OutputDefinition, ScopeNode, StepNode, WorkflowNode } from "../../language/model.js";
import { resolveFromWorkflow } from "../../module-resolution.js";
import { runWithoutRuntimeContext } from "../../kernel/runtime-binding.js";
import { readModel, WorkflowStructureError, type LoadedDefinition } from "./source.js";
import { generateWorkflow, type ChildDefinition, type ExternalStepModuleReference, type GeneratedWorkflow } from "./workflow-generator.js";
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

// Keep step objects and their link keys in the same clone. Only in-memory
// compiler data crosses this boundary. Published modules are ordinary JS.
type Definition = { file: string; workflow: WorkflowNode; links: Map<StepNode, string> };
type SchemaCache = Map<string, string>;
export type ModuleSource = Pick<GeneratedWorkflow, "sourcePath" | "entrySource">;
export async function resolveDependencies({ root, resources }: { root: Uint8Array; resources: boolean }) {
  const children = new Map<string, ModuleSource>();
  const catalog = new Map<string, ChildDefinition>();
  const schemas = new Map<string, string>();
  const cache: SchemaCache = new Map();
  // Complete each definition before advancing to its next sibling. One
  // cache serves the entire graph and stays within this step.
  const definition = await walkDefinitions(deserialize(root), readModel, async child => {
    const contracts = await prepareSchemas(child.workflow, cache, schemas);
    const generated = generateDefinition(child, contracts, catalog, true);
    if (resources) await validateResources({ modules: generated.modules });
    const { sourcePath, entrySource, definitionIdentity, catalog: nodes } = generated;
    children.set(child.file, { sourcePath, entrySource });
    catalog.set(child.file, { sourcePath, definitionIdentity, catalog: nodes });
  });
  const contracts = await prepareSchemas(definition.workflow, cache, schemas);
  return { definition: serialize(definition), catalog, children, schemas, contracts };
}

export async function walkDefinitions(
  root: LoadedDefinition, load: typeof readModel, onChild: (definition: Definition) => Promise<void>,
) {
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

  async function visit(definition: LoadedDefinition, dependencies: Dependency[]): Promise<Definition> {
    const { workflow, calls } = definition;
    const links = new Map<StepNode, string>();
    for (const step of references(workflow.children)) {
      if (definition === root && !active.size) active.add(await realpath(workflow.sourcePath));
      let target = step.source.src;
      try {
        target = /^file:/i.test(target) ? resolve(fileURLToPath(new URL(target)))
          : resolve(dirname(workflow.sourcePath), target);
        const canonical = await realpath(target);
        if (active.has(canonical)) {
          throw new Error(`Circular workflow reference: ${[...active, canonical].join(" -> ")}`);
        }
        const fills = calls?.get(step);
        const key = fills ? JSON.stringify([target, [...fills]]) : target;
        let dependency = completed.get(key);
        if (dependency) {
          checkCached(dependency, new Set(), []);
        } else {
          if (!(await stat(target)).isFile()) {
            throw new Error("Workflow source is not a regular file");
          }
          active.add(canonical);
          const nested: Dependency[] = [];
          const child = await visit(await load(target, fills), nested);
          await onChild(child);
          active.delete(canonical);
          dependency = { file: child.file, canonical, children: nested };
          completed.set(key, dependency);
        }
        links.set(step, dependency.file);
        dependencies.push(dependency);
      } catch (cause) {
        throw new Error(`${workflow.sourcePath}${at(step.location)} -> ${target}${diagnostic(cause)}`, { cause });
      }
    }
    const file = definition === root ? "workflow.gen.mjs" : `child-${completed.size}.gen.mjs`;
    return { file, workflow, links };
  }
  return visit(root, []);
}

async function prepareSchemas(
  workflow: WorkflowNode, cache: SchemaCache, schemas: Map<string, string>,
) {
  const contracts = new Map<string, string>();
  for (const binding of dataBindings(workflow)) {
    const src = binding.schema;
    if (src === undefined || contracts.has(src)) continue;
    try {
      // Resolve at the logical XML parent first. A schema has no external
      // dependencies, so aliases of that file can share preparation.
      const path = await realpath(schemaPath(src, workflow.sourcePath));
      let digest = cache.get(path);
      if (!digest) {
        const { compileSchema } = await import("./schema-compiler.js");
        const compiled = await compileSchema(path);
        digest = compiled.digest;
        schemas.set(digest, compiled.module);
        cache.set(path, digest);
      }
      contracts.set(src, digest);
    } catch (cause) {
      throw new Error(`${workflow.sourcePath}${at(binding.location)} schema ${src}${diagnostic(cause)}`, { cause });
    }
  }
  return contracts;
}

function generateDefinition(
  { workflow, links }: Definition,
  contracts: Map<string, string>,
  children: Map<string, ChildDefinition>,
  child: boolean,
) {
  return generateWorkflow(workflow, {
    runtimeModuleSpecifier: new URL("../../generated-runtime.js", import.meta.url).href,
    resolveExternalStepModule, contracts, links, children, child,
  });
}

export function generate({ definition, contracts, children, resources }: {
  definition: Uint8Array;
  contracts: Map<string, string>;
  children: Map<string, ChildDefinition>;
  resources: boolean;
}) {
  const { sourcePath, entrySource, modules } = generateDefinition(deserialize(definition), contracts, children, false);
  return { module: { sourcePath, entrySource }, modules: resources ? modules : undefined };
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

export async function validateResources({ modules }: { modules?: GeneratedWorkflow["modules"] }) {
  if (!modules) return;
  for (const step of modules.modules) {
    // Static host resolution must not inherit the compiler task's runtime fallback.
    const url = runWithoutRuntimeContext(() =>
      resolveFromWorkflow(resolveExternalStepModule(step), step.sourcePath));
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
