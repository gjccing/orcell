import type {
  ExecutableNode,
  ScopeNode,
  StepNode,
  WorkflowNode,
} from "./core-model.js";

export type FunctionModulePath = readonly number[];

export type ExternalFunctionModule = {
  readonly kind: "external";
  readonly path: FunctionModulePath;
  readonly id?: string;
  readonly src: string;
  readonly export?: string;
  readonly sourcePath: string;
};

export type FunctionModule = ExternalFunctionModule;

export type FunctionModulePlan = {
  readonly sourcePath: string;
  readonly modules: readonly FunctionModule[];
};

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
  const external: ExternalFunctionModule = {
    ...step.source,
    path,
    sourcePath,
  };
  if (step.id !== undefined) {
    return { ...external, id: step.id };
  }
  return external;
}
