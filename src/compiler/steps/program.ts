import { deserialize, serialize } from "node:v8";
import { access, constants, realpath, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ExecutableNode, InputDefinition, OutputDefinition, ScopeNode, StepNode, WorkflowNode } from "../../language/model.js";
import { resolveFromWorkflow } from "../../module-resolution.js";
import { runWithoutRuntimeContext } from "../../kernel/runtime-binding.js";
import { runInternal } from "../../kernel/bootstrap.js";
import { loadWorkflow } from "../index.js";
import { WorkflowStructureError } from "./source.js";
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
type Generated = {
  module: ModuleSource; info: ChildDefinition; schemas: Map<string, string>; cache: SchemaCache;
};

export async function resolveDependencies({ root, resources }: { root: Uint8Array; resources: boolean }) {
  const children = new Map<string, ModuleSource>();
  const catalog = new Map<string, ChildDefinition>();
  const schemas = new Map<string, string>();
  let cache: SchemaCache = new Map();
  const definition = await walkDefinitions(deserialize(root), loadWorkflow, async child => {
    // Finish each child before reading its next sibling. A later missing
    // source must not mask an earlier expression, schema or resource error.
    const imports = new Map([...child.links.values()].map(file => {
      const { sourcePath, definitionIdentity } = catalog.get(file)!;
      return [file, { sourcePath, definitionIdentity, catalog: [] }];
    }));
    const result = await runInternal<Generated>(new URL("../generate.gen.mjs", import.meta.url), {
      definition: serialize(child), children: imports, cache, resources, child: true,
    });
    cache = result.cache;
    for (const [digest, code] of result.schemas) schemas.set(digest, code);
    children.set(child.file, result.module);
    catalog.set(child.file, result.info);
  });
  return { definition: serialize(definition), catalog, children, schemas, cache };
}

export async function walkDefinitions(
  root: WorkflowNode, load: typeof loadWorkflow, onChild: (definition: Definition) => Promise<void>,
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

  async function visit(workflow: WorkflowNode, dependencies: Dependency[]): Promise<Definition> {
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
          const child = await visit(await load(target), nested);
          await onChild(child);
          active.delete(canonical);
          dependency = { file: child.file, canonical, children: nested };
          completed.set(target, dependency);
        }
        links.set(step, dependency.file);
        dependencies.push(dependency);
      } catch (cause) {
        throw new Error(`${workflow.sourcePath}${at(step.location)} -> ${target}${diagnostic(cause)}`, { cause });
      }
    }
    const file = workflow === root ? "workflow.gen.mjs" : `child-${completed.size}.gen.mjs`;
    return { file, workflow, links };
  }
  return visit(root, []);
}

export async function resolveSchemas({ definition, cache }: {
  definition: Uint8Array; cache: SchemaCache;
}) {
  const { workflow }: Definition = deserialize(definition);
  const schemas = new Map<string, string>();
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
  return { contracts, schemas, cache };
}

export function generate({ definition, contracts, children, child, resources }: {
  definition: Uint8Array;
  contracts: Map<string, string>;
  children: Map<string, ChildDefinition>;
  resources: boolean;
  child: boolean;
}) {
  const { workflow, links }: Definition = deserialize(definition);
  const generated = generateWorkflow(workflow, {
    runtimeModuleSpecifier: new URL("../../generated-runtime.js", import.meta.url).href,
    resolveExternalStepModule, contracts, links, children, child,
  });
  const { sourcePath, entrySource, definitionIdentity, catalog } = generated;
  return {
    module: { sourcePath, entrySource },
    info: child ? { sourcePath, definitionIdentity, catalog } : undefined,
    modules: resources ? generated.modules : undefined,
  };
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
