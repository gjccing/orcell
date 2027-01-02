import { deserialize, serialize } from "node:v8";
import { access, constants, realpath, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ExecutableNode, ExternalScopeNode, InputDefinition, OutputDefinition, WorkflowNode } from "../../language/model.js";
import { resolveFromWorkflow, workflowModuleSpecifier } from "../../module-resolution.js";
import { runWithoutRuntimeContext } from "../../kernel/runtime-binding.js";
import { readModel, WorkflowStructureError, type LoadedDefinition } from "./source.js";
import { contractKey } from "./expression-generator.js";
import { generateWorkflow, type ChildDefinition, type GeneratedWorkflow } from "./workflow-generator.js";
import { XmlParseError, type SourceLocation } from "../../language/xml.js";

function* references(children: ExecutableNode[]): Generator<ExternalScopeNode> {
  for (const child of children) {
    if (child.kind !== "scope") continue;
    if ("source" in child) yield child;
    else yield* references(child.children);
  }
}

function* dataBindings(
  node: WorkflowNode | ExecutableNode,
): Generator<InputDefinition | OutputDefinition> {
  yield* node.inputs;
  if ("source" in node) return;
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
    return error.issues.map(i => `${i.location?.sourcePath ? `: ${i.location.sourcePath}` : ""}${at(i.location)}: ${i.message}`).join("\n");
  }
  const location = error instanceof XmlParseError ? at(error.location) : "";
  return `${location}: ${error instanceof Error ? error.message : String(error)}`;
}

// Keep step objects and their link keys in the same clone. Only in-memory
// compiler data crosses this boundary. Published modules are ordinary JS.
type Definition = { file: string; workflow: WorkflowNode; links: Map<ExternalScopeNode, string>; composed?: boolean };
type SchemaCache = Map<string, string>;
export type ModuleSource = Pick<GeneratedWorkflow, "sourcePath" | "entrySource" | "origins">;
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
    const { sourcePath, entrySource, origins, definitionIdentity, composed, catalog: nodes } = generated;
    children.set(child.file, { sourcePath, entrySource, origins });
    catalog.set(child.file, { sourcePath, definitionIdentity, composed, catalog: nodes });
  });
  const contracts = await prepareSchemas(definition.workflow, cache, schemas);
  return { definition: serialize(definition), catalog, children, schemas, contracts };
}

export async function walkDefinitions(
  root: LoadedDefinition, load: typeof readModel, onChild: (definition: Definition) => Promise<void>,
) {
  type Dependency = { canonical: string; key: string; file: string; children: Dependency[] };
  const completed = new Map<string, Dependency>();
  const active = new Map<string, string>();
  const origins = new Map<string, string>();
  const activeSites = new Set<string>();

  // A previously compiled subtree can contain a symlink to a new caller.
  function checkCached(node: Dependency, visited: Set<Dependency>, path: string[]) {
    if (active.has(node.key)) {
      throw new Error(`Circular workflow reference: ${[...active.values(), ...path, node.canonical].join(" -> ")}`);
    }
    if (visited.has(node)) return;
    visited.add(node);
    path.push(node.canonical);
    for (const child of node.children) checkCached(child, visited, path);
    path.pop();
  }

  async function visit(definition: LoadedDefinition, dependencies: Dependency[]): Promise<Definition> {
    const { workflow, calls } = definition;
    const links = new Map<ExternalScopeNode, string>();
    for (const scope of references(workflow.children)) {
      if (definition === root && !active.size) {
        const canonical = await realpath(workflow.sourcePath);
        active.set(canonical, canonical);
        origins.set(workflow.sourcePath, canonical);
      }
      const sourcePath = scope.location?.sourcePath ?? workflow.sourcePath;
      let target = scope.source.src;
      try {
        target = /^file:/i.test(target) ? resolve(fileURLToPath(new URL(target)))
          : resolve(dirname(sourcePath), target);
        const canonical = await realpath(target);
        origins.set(target, canonical);
        const fills = calls?.get(scope);
        const slots = fills && [...fills].sort(([a], [b]) => a < b ? -1 : Number(a > b));
        const key = slots ? JSON.stringify([target, slots]) : target;
        // Resolve resources from logical paths, but do not let a recursive
        // symlink path produce an endless series of distinct active variants.
        const activeKey = slots ? JSON.stringify([canonical, slots], (name, value) =>
          name === "sourcePath" ? origins.get(value) ?? value : value) : canonical;
        if (active.has(activeKey)) {
          throw new Error(`Circular workflow reference: ${[...active.values(), canonical].join(" -> ")}`);
        }
        let dependency = completed.get(key);
        if (dependency) {
          checkCached(dependency, new Set(), []);
        } else {
          if (!(await stat(target)).isFile()) {
            throw new Error("Workflow source is not a regular file");
          }
          // Template-owned calls are produced afresh on every load, before
          // substitution. Re-entering their lexical site can grow new fills
          // indefinitely. Transplanted calls consume an already finite tree.
          const location = scope.location;
          const site = slots && location && !location.sourcePath
            ? JSON.stringify([origins.get(workflow.sourcePath), location.line, location.column, canonical])
            : undefined;
          if (site && activeSites.has(site)) {
            throw new Error(`Circular workflow reference: ${[...active.values(), canonical].join(" -> ")}`);
          }
          if (site) activeSites.add(site);
          active.set(activeKey, canonical);
          const nested: Dependency[] = [];
          const child = await visit(await load(target, fills), nested);
          await onChild(child);
          active.delete(activeKey);
          if (site) activeSites.delete(site);
          dependency = { file: child.file, canonical, key: activeKey, children: nested };
          completed.set(key, dependency);
        }
        links.set(scope, dependency.file);
        dependencies.push(dependency);
      } catch (cause) {
        throw new Error(`${sourcePath}${at(scope.location)} -> ${target}${diagnostic(cause)}`, { cause });
      }
    }
    const file = definition === root ? "workflow.gen.mjs" : `child-${completed.size}.gen.mjs`;
    return { file, workflow, links, composed: definition.composed };
  }
  return visit(root, []);
}

async function prepareSchemas(
  workflow: WorkflowNode, cache: SchemaCache, schemas: Map<string, string>,
) {
  const contracts = new Map<string, string>();
  for (const binding of dataBindings(workflow)) {
    const src = binding.schema;
    if (src === undefined) continue;
    const key = contractKey(binding, workflow.sourcePath);
    if (contracts.has(key)) continue;
    const sourcePath = binding.location?.sourcePath ?? workflow.sourcePath;
    try {
      // Resolve at the logical XML parent first. A schema has no external
      // dependencies, so aliases of that file can share preparation.
      const path = await realpath(schemaPath(src, sourcePath));
      let digest = cache.get(path);
      if (!digest) {
        const { compileSchema } = await import("./schema-compiler.js");
        const compiled = await compileSchema(path);
        digest = compiled.digest;
        schemas.set(digest, compiled.module);
        cache.set(path, digest);
      }
      contracts.set(key, digest);
    } catch (cause) {
      throw new Error(`${sourcePath}${at(binding.location)} schema ${src}${diagnostic(cause)}`, { cause });
    }
  }
  return contracts;
}

function generateDefinition(
  { workflow, links, file, composed }: Definition,
  contracts: Map<string, string>,
  children: Map<string, ChildDefinition>,
  child: boolean,
) {
  return generateWorkflow(workflow, {
    runtimeModuleSpecifier: new URL("../../generated-runtime.js", import.meta.url).href,
    resolveExternalStepModule: ({ src }) => workflowModuleSpecifier(src),
    contracts, links, children, child, file, composed,
  });
}

export function generate({ definition, contracts, children, resources }: {
  definition: Uint8Array;
  contracts: Map<string, string>;
  children: Map<string, ChildDefinition>;
  resources: boolean;
}) {
  const { sourcePath, entrySource, origins, modules } = generateDefinition(deserialize(definition), contracts, children, false);
  return { module: { sourcePath, entrySource, origins }, modules: resources ? modules : undefined };
}

export async function validateResources({ modules }: { modules?: GeneratedWorkflow["modules"] }) {
  if (!modules) return;
  for (const step of modules.modules) {
    try {
      await validateModule(step);
    } catch (cause) {
      if (!step.location) throw cause;
      throw new Error(`${step.sourcePath}${at(step.location)}${diagnostic(cause)}`, { cause });
    }
  }
}

async function validateModule(step: GeneratedWorkflow["modules"]["modules"][number]) {
  // Static host resolution must not inherit the compiler task's runtime fallback.
  const url = runWithoutRuntimeContext(() =>
    resolveFromWorkflow(workflowModuleSpecifier(step.src), step.sourcePath));
  if (isBuiltin(url)) return;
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
