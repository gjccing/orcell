import { createHash } from "node:crypto";
import type { NodeInfo } from "../../kernel/observability.js";
import type {
  ExecutableNode,
  InputDefinition,
  OutputDefinition,
  ScopeNode,
  StepNode,
  ExternalScopeNode,
  WorkflowNode,
} from "../../language/model.js";
import {
  generateInputBindings,
  generateOutputBindings,
} from "./expression-generator.js";
import {
  generateFunctionModules,
  type FunctionModule,
  type FunctionModulePath,
  type FunctionModulePlan,
} from "./function-module-generator.js";

export type ExternalStepModuleReference = {
  readonly src: string;
  readonly sourcePath: string;
  readonly path: FunctionModulePath;
};

export type WorkflowGeneratorOptions = {
  readonly contracts?: ReadonlyMap<string, string>;
  readonly child?: boolean;
  readonly file?: string;
  readonly composed?: boolean;
  readonly children?: ReadonlyMap<string, ChildDefinition>;
  readonly links?: ReadonlyMap<ExternalScopeNode, string>;
  readonly runtimeModuleSpecifier: string;
  readonly resolveExternalStepModule: (
    reference: ExternalStepModuleReference,
  ) => string | URL;
};

export type ChildDefinition = Pick<GeneratedWorkflow, "sourcePath" | "definitionIdentity" | "catalog" | "composed">;

export type GeneratedWorkflow = {
  readonly catalog: readonly NodeInfo[];
  readonly definitionIdentity: string;
  readonly sourcePath: string;
  readonly entrySource: string;
  readonly modules: FunctionModulePlan;
  readonly origins?: Map<string, SourceModule>;
  readonly composed?: boolean;
};

export type SourceModule = { sourcePath: string; entrySource: string };
type Origin = { file: string; namespace: string; declarations: string[]; resolvers?: true };

type GenerationState = {
  readonly definitionIdentity: string;
  readonly sourcePath: string;
  readonly modulesByPath: Map<string, FunctionModule>;
  readonly options: WorkflowGeneratorOptions;
  readonly declarations: string[];
  readonly catalog: NodeInfo[];
  readonly origins: Map<string, Origin>;
};

export function generateWorkflow(
  workflow: WorkflowNode,
  options: WorkflowGeneratorOptions,
): GeneratedWorkflow {
  assertOptions(options);

  const modules = generateFunctionModules(workflow);
  const identity = createHash("sha256").update(JSON.stringify(workflow));
  for (const contract of options.contracts ?? []) identity.update(JSON.stringify(contract));
  let composed = options.composed;
  for (const [index, file] of [...(options.links?.values() ?? [])].entries()) {
    const child = options.children?.get(file);
    if (child && (options.composed || child.composed)) {
      identity.update(JSON.stringify([index, child.definitionIdentity]));
      composed = true;
    }
  }
  const state: GenerationState = {
    definitionIdentity: identity.digest("hex"),
    sourcePath: workflow.sourcePath,
    modulesByPath: indexModules(modules),
    options,
    declarations: [...new Set(options.contracts?.values())].map(digest =>
      `import schema_${digest} from "./schema-${digest}.gen.mjs";`),
    catalog: [],
    origins: new Map(),
  };

  emitContainerBindings(
    state,
    "workflow",
    workflow.inputs,
    workflow.outputs,
  );
  emitExecutableDeclarations(state, workflow.children, []);

  if (!options.child && options.children) {
    const included = new Set<string>();
    for (const child of options.children.values()) {
      if (included.has(child.definitionIdentity)) continue;
      included.add(child.definitionIdentity);
      for (const node of child.catalog) state.catalog.push(node);
    }
  }
  return {
    catalog: state.catalog,
    definitionIdentity: state.definitionIdentity,
    sourcePath: workflow.sourcePath,
    entrySource: renderEntryModule(workflow, state),
    modules,
    ...(composed && { composed }),
    ...(state.origins.size && { origins: new Map([...state.origins].map(([sourcePath, origin]) =>
      [origin.file, { sourcePath, entrySource: origin.declarations.join("\n") }])) }),
  };
}

function assertOptions(options: WorkflowGeneratorOptions): void {
  if (
    typeof options.runtimeModuleSpecifier !== "string" ||
    options.runtimeModuleSpecifier.trim() === ""
  ) {
    throw new Error("Shared runtime module specifier is required");
  }

  if (typeof options.resolveExternalStepModule !== "function") {
    throw new Error("External step module resolver is required");
  }
}

function indexModules(
  plan: FunctionModulePlan,
): Map<string, FunctionModule> {
  const modulesByPath = new Map<string, FunctionModule>();
  for (const module of plan.modules) {
    modulesByPath.set(pathKey(module.path), module);
  }
  return modulesByPath;
}

function emitExecutableDeclarations(
  state: GenerationState,
  children: readonly ExecutableNode[],
  parentPath: readonly number[],
): void {
  for (const [index, child] of children.entries()) {
    const path = [...parentPath, index];
    const nodeKey = state.options.child ? `${state.definitionIdentity}:${pathKey(path)}` : pathKey(path);
    const info: NodeInfo = {
      nodeKey,
      sourcePath: state.sourcePath,
      definitionIdentity: state.definitionIdentity,
      nodeKind: child.kind,
      nodeId: child.id,
      ...child.location,
    };
    state.catalog.push(info);
    if (!("source" in child)) {
      emitScopeDeclarations(state, child, path, nodeKey);
      continue;
    }
    emitCallDeclarations(state, child, path, info);
  }
}

function emitScopeDeclarations(
  state: GenerationState,
  scope: ScopeNode,
  path: readonly number[],
  nodeKey: string,
): void {
  const id = identifier(path);
  emitContainerBindings(state, id, scope.inputs, scope.outputs);
  emitExecutableDeclarations(state, scope.children, path);
  state.declarations.push(renderScopeRegistration(scope, path, nodeKey));
}

function emitCallDeclarations(
  state: GenerationState,
  call: StepNode | ExternalScopeNode,
  path: readonly number[],
  info: NodeInfo,
): void {
  const id = identifier(path);
  state.declarations.push(
    `const inputs_${id} = ${generateInputBindings(call.inputs, bindingOptions(state))};`,
  );
  info.src = call.source.src;
  if (call.kind === "scope") {
    const file = state.options.links?.get(call);
    const child = file && state.options.children?.get(file);
    if (!child) throw new Error(`Unresolved workflow: ${call.source.src}`);
    info.childSourcePath = child.sourcePath;
    info.childDefinitionIdentity = child.definitionIdentity;
    state.declarations.push(`import { runChild as child_${id} } from ${JSON.stringify("./" + file)};`);
  } else {
    info.export = call.source.export ?? "default";
    state.declarations.push(renderStepModule(state, path));
  }
  state.declarations.push(renderCallRegistration(call, path, info.nodeKey));
}

function emitContainerBindings(
  state: GenerationState,
  id: string,
  inputs: readonly InputDefinition[],
  outputs: readonly OutputDefinition[],
): void {
  state.declarations.push(
    `const inputs_${id} = ${generateInputBindings(inputs, bindingOptions(state))};`,
  );
  state.declarations.push(
    `const outputs_${id} = ${generateOutputBindings(outputs, bindingOptions(state))};`,
  );
}

function renderStepModule(
  state: GenerationState,
  path: readonly number[],
): string {
  const module = state.modulesByPath.get(pathKey(path));
  if (module === undefined) {
    throw new Error(`Missing function module for step path ${pathKey(path)}`);
  }

  const id = identifier(path);
  const resolved = state.options.resolveExternalStepModule({
    src: module.src,
    sourcePath: module.sourcePath,
    path: module.path,
  });
  const specifier = JSON.stringify(moduleHref(resolved));
  if (module.sourcePath !== state.sourcePath) {
    const origin = originModule(state, module.sourcePath);
    if (!origin.resolvers) {
      origin.declarations.push(
        "export const resolve = specifier => import.meta.resolve(specifier);",
        "export const load = specifier => import(specifier);",
      );
      origin.resolvers = true;
    }
    return `const module_${id} = {
  resolve: () => ${origin.namespace}.resolve(${specifier}),
  load: () => ${origin.namespace}.load(${specifier}),
};`;
  }
  return `const module_${id} = {
  resolve: () => import.meta.resolve(${specifier}),
  load: () => import(${specifier}),
};`;
}

// Evaluators and module loaders keep native import semantics in a module
// registered to their own logical XML parent, even inside a mixed definition.
function originModule(state: GenerationState, sourcePath: string): Origin {
  let origin = state.origins.get(sourcePath);
  if (!origin) {
    const index = state.origins.size;
    const owner = (state.options.file ?? "workflow.gen.mjs").replace(/\.gen\.mjs$/, "");
    origin = { file: `${owner}-origin-${index}.gen.mjs`, namespace: `origin_${index}`, declarations: [] };
    state.origins.set(sourcePath, origin);
    state.declarations.push(`import * as ${origin.namespace} from ${JSON.stringify("./" + origin.file)};`);
  }
  return origin;
}

function bindingOptions(state: GenerationState) {
  return {
    sourcePath: state.sourcePath,
    contracts: state.options.contracts,
    foreignEvaluator(source: string, sourcePath: string) {
      const origin = originModule(state, sourcePath);
      const name = `evaluate_${origin.declarations.length}`;
      origin.declarations.push(`export const ${name} = ${source};`);
      return `${origin.namespace}.${name}`;
    },
  };
}

function moduleHref(resolved: string | URL): string {
  if (typeof resolved === "string") {
    if (resolved.trim() === "") {
      throw new Error("External step module URL is required");
    }
    return resolved;
  }

  return resolved.href;
}

function renderCallRegistration(call: StepNode | ExternalScopeNode, path: readonly number[], key: string): string {
  const id = identifier(path);
  const node = renderRegisteredNode({
    key,
    id: call.id,
    kind: call.kind,
    contractedInputs: call.inputs.some(input => input.schema !== undefined) ? `inputs_${id}` : undefined,
    execute: [
      "async execute(supplied, signal) {",
      "      throwIfAborted(signal);",
      `      const input = await prepareInputs(owner.context, inputs_${id}, supplied);`,
      "      throwIfAborted(signal);",
      "      owner.trace?.input?.(() => input);",
      ...(call.kind === "scope" ? [
        `      return child_${id}(input, signal, owner.trace, owner.instanceId);`,
      ] : [
        `      const stepFunction = await loadStepFunction(module_${id}, owner.trace, ${JSON.stringify(call.source.export ?? "default")});`,
        "      throwIfAborted(signal);",
        "      return executeStep(stepFunction, input);",
      ]),
      "    }",
    ].join("\n"),
  });

  return [
    `function register_${id}(owner) {`,
    `  owner.registry.register(${node});`,
    "}",
  ].join("\n");
}

function renderScopeRegistration(
  scope: ScopeNode,
  path: readonly number[],
  key: string,
): string {
  const id = identifier(path);
  const childRegistrations = scope.children
    .map((_, index) => `        register_${identifier([...path, index])}(child);`)
    .join("\n");
  const createChild =
    scope.id === undefined
      ? "const child = createScopeInstance(owner);"
      : `const child = createScopeInstance(owner, ${JSON.stringify(scope.id)});`;

  const node = renderRegisteredNode({
    key,
    id: scope.id,
    kind: "scope",
    contractedInputs: scope.inputs.some(input => input.schema !== undefined) ? `inputs_${id}` : undefined,
    execute: [
      "async execute(supplied, signal) {",
      `      const prepared = await prepareInputs(owner.context, inputs_${id}, supplied);`,
      "      throwIfAborted(signal);",
      "      owner.trace?.input?.(() => prepared);",
      `      ${createChild}`,
      "      bindPreparedInputs(child.context, prepared);",
      "      return child.lifecycle.run({",
      "        signal,",
      "        initialize() {",
      childRegistrations,
      "        },",
      "        resolveOutput() {",
      `          return resolveOutputs(child.context, outputs_${id});`,
      "        },",
      "      });",
      "    }",
    ]
      .filter((line) => line !== "")
      .join("\n"),
  });

  return [
    `function register_${id}(owner) {`,
    `  owner.registry.register(${node});`,
    "}",
  ].join("\n");
}

function renderRegisteredNode(node: {
  key: string;
  id?: string;
  kind: "step" | "scope";
  contractedInputs?: string;
  execute: string;
}): string {
  const lines = [
    "{",
    `    key: ${JSON.stringify(node.key)},`,
  ];
  if (node.id !== undefined) {
    lines.push(`    id: ${JSON.stringify(node.id)},`);
  }
  if (node.contractedInputs) lines.push(`    inputLabels: bindingLabels(${node.contractedInputs}),`);
  lines.push(`    kind: ${JSON.stringify(node.kind)},`);
  lines.push(`    ${node.execute},`);
  lines.push("  }");
  return lines.join("\n");
}

function renderEntryModule(
  workflow: WorkflowNode,
  state: GenerationState,
): string {
  const identity = JSON.stringify(state.definitionIdentity);
  const registrations = workflow.children
    .map((_, index) => `        register_${identifier([index])}(instance);`)
    .join("\n");

  return [
    "import {",
    "  bindPreparedInputs,",
    "  bindWorkflowInputs,",
    ...(state.options.contracts?.size ? ["  dataContract,", "  bindingLabels,"] : []),
    "  createScopeInstance,",
    "  createWorkflowInstance,",
    "  executeStep,",
    "  loadStepFunction,",
    "  prepareInputs,",
    "  resolveOutputs,",
    "  runWithoutRuntimeContext,",
    `} from ${JSON.stringify(state.options.runtimeModuleSpecifier)};`,
    "",
    "function throwIfAborted(signal) {",
    "  if (signal.aborted) {",
    "    throw signal.reason;",
    "  }",
    "}",
    "",
    state.declarations.join("\n\n"),
    "",
    ...(state.options.child ? [
      "export function runChild(supplied, signal, trace, parentInstanceId) {",
      // Record the calling task before clearing its binding for child evaluators.
      `  const instance = createWorkflowInstance(${JSON.stringify(workflow.sourcePath)}, trace, parentInstanceId, ${identity});`,
      "  return runWithoutRuntimeContext(() => {",
    ] : [
      "export default async function runWorkflow(",
      "  supplied = {},",
      "  { signal, trace, runtime } = {},",
      ") {",
      "  if (runtime && runtime !== runWithoutRuntimeContext) {",
      '    throw new Error("Workflow entry belongs to a different Orcell runtime");',
      "  }",
      "  return runWithoutRuntimeContext(async () => {",
      `    trace?.definition?.(${JSON.stringify(workflow.sourcePath)}, ${JSON.stringify(state.catalog)}, ${identity});`,
      `    const instance = createWorkflowInstance(${JSON.stringify(workflow.sourcePath)}, trace);`,
    ]),
    "    return instance.lifecycle.run({",
    "      signal,",
    "      async initialize() {",
    "        await bindWorkflowInputs(instance.context, inputs_workflow, supplied);",
    `        trace?.input?.(() => instance.context.snapshot().input${state.options.child ? ", instance.instanceId" : ""});`,
    registrations,
    "      },",
    "      resolveOutput() {",
    "        return resolveOutputs(instance.context, outputs_workflow);",
    "      },",
    "    });",
    "  });",
    "}",
    "",
  ]
    .filter((line, index, lines) => !(line === "" && lines[index - 1] === ""))
    .join("\n");
}

function identifier(path: readonly number[]): string {
  return path.length === 0 ? "workflow" : path.join("_");
}

function pathKey(path: FunctionModulePath): string {
  return JSON.stringify(path);
}
