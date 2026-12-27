import type {
  ExecutableNode,
  ScopeNode,
  StepNode,
  WorkflowNode,
} from "./core-model.js";

export type FunctionModulePath = readonly number[];

export type InlineFunctionModule = {
  readonly kind: "inline";
  readonly path: FunctionModulePath;
  readonly id?: string;
  readonly filePath: string;
  readonly source: string;
};

export type ExternalFunctionModule = {
  readonly kind: "external";
  readonly path: FunctionModulePath;
  readonly id?: string;
  readonly src: string;
  readonly sourcePath: string;
};

export type FunctionModule = InlineFunctionModule | ExternalFunctionModule;

export type FunctionModulePlan = {
  readonly sourcePath: string;
  readonly modules: readonly FunctionModule[];
};

const MODULE_EXTENSION = ".mjs";

export function generateFunctionModules(
  workflow: WorkflowNode,
): FunctionModulePlan {
  const modules: FunctionModule[] = [];
  collectModules(workflow.children, [], workflow.sourcePath, modules);
  return {
    sourcePath: workflow.sourcePath,
    modules,
  };
}

function collectModules(
  children: readonly ExecutableNode[],
  identityPath: readonly number[],
  sourcePath: string,
  modules: FunctionModule[],
): void {
  for (const [index, child] of children.entries()) {
    const childIdentity = [...identityPath, index];
    if (child.kind === "scope") {
      collectScopeModules(child, childIdentity, sourcePath, modules);
      continue;
    }

    modules.push(createStepModule(child, childIdentity, sourcePath));
  }
}

function collectScopeModules(
  scope: ScopeNode,
  identityPath: readonly number[],
  sourcePath: string,
  modules: FunctionModule[],
): void {
  collectModules(scope.children, identityPath, sourcePath, modules);
}

function createStepModule(
  step: StepNode,
  path: FunctionModulePath,
  sourcePath: string,
): FunctionModule {
  if (step.source.kind === "external") {
    return createExternalModule(step, path, step.source.src, sourcePath);
  }

  const inline: InlineFunctionModule = {
    kind: "inline",
    path,
    filePath: toRelativeModulePath(path),
    source: step.source.code,
  };
  if (step.id !== undefined) {
    return { ...inline, id: step.id };
  }
  return inline;
}

function createExternalModule(
  step: StepNode,
  path: FunctionModulePath,
  src: string,
  sourcePath: string,
): ExternalFunctionModule {
  const external: ExternalFunctionModule = {
    kind: "external",
    path,
    src,
    sourcePath,
  };
  if (step.id !== undefined) {
    return { ...external, id: step.id };
  }
  return external;
}

function toRelativeModulePath(path: FunctionModulePath): string {
  const fileIndex = path[path.length - 1];
  const directories = path.slice(0, -1).map(String);
  return ["nodes", ...directories, `${fileIndex}${MODULE_EXTENSION}`].join("/");
}
