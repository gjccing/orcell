import { access, constants, readFile, realpath, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ExecutableNode, InputDefinition, OutputDefinition, ScopeNode, StepNode, WorkflowNode } from "./language/model.js";
import { resolveFromWorkflow } from "./module-resolution.js";
import { transformWorkflow } from "./language/transform.js";
import type { StructureIssue } from "./language/semantics.js";
import { generateWorkflow, type ExternalStepModuleReference, type GeneratedWorkflow } from "./workflow-generator.js";
import { parseXml, XmlParseError, type SourceLocation } from "./language/xml.js";

export class WorkflowStructureError extends Error {
  readonly sourcePath: string;
  readonly issues: readonly StructureIssue[];

  constructor(sourcePath: string, issues: readonly StructureIssue[]) {
    super(`Workflow structure validation failed: ${sourcePath}`);
    this.name = "WorkflowStructureError";
    this.sourcePath = sourcePath;
    this.issues = issues;
  }
}

export async function loadWorkflow(sourcePath: string): Promise<WorkflowNode> {
  const absoluteSourcePath = resolve(sourcePath);
  const xml = await readFile(absoluteSourcePath, "utf8");
  const document = parseXml(xml);
  const transformed = transformWorkflow(document, absoluteSourcePath);
  if (!transformed.ok) {
    throw new WorkflowStructureError(absoluteSourcePath, transformed.issues);
  }

  return transformed.model;
}

/** Static by default. Neither mode imports steps or writes an artifact. */
export async function validateWorkflow(
  sourcePath: string,
  { resources = false }: { resources?: boolean } = {},
): Promise<void> {
  await compileProgram(await loadWorkflow(sourcePath), resources);
}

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

export async function compileProgram(root: WorkflowNode, resources = false) {
  const children = new Map<string, GeneratedWorkflow>();
  type Dependency = { canonical: string; file: string; children: Dependency[] };
  const completed = new Map<string, Dependency>();
  const active = new Set<string>();
  const schemaCache = new Map<string, string>();
  const schemas = new Map<string, string>();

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

  async function compile(workflow: WorkflowNode, dependencies: Dependency[]): Promise<GeneratedWorkflow> {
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
          const child = await compile(await loadWorkflow(target), nested);
          active.delete(canonical);
          const file = `child-${children.size}.gen.mjs`;
          dependency = { file, canonical, children: nested };
          completed.set(target, dependency);
          children.set(file, child);
        }
        links.set(step, dependency.file);
        dependencies.push(dependency);
      } catch (cause) {
        throw new Error(`${workflow.sourcePath}${at(step.location)} -> ${target}${diagnostic(cause)}`, { cause });
      }
    }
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
        throw new Error(`${workflow.sourcePath}${at(binding.location)} schema ${src}${diagnostic(cause)}`, { cause });
      }
    }
    const generated = generateWorkflow(workflow, {
      runtimeModuleSpecifier: new URL("./generated-runtime.js", import.meta.url).href,
      resolveExternalStepModule,
      contracts,
      links,
      children,
      child: workflow !== root,
    });
    if (resources) await checkResources(generated);
    return generated;
  }
  return { entry: await compile(root, []), children, schemas };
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
