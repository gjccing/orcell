import type { SourceLocation } from "../../language/xml.js";
import type {
  ExecutableNode,
  WorkflowNode,
} from "../../language/model.js";

export type FunctionModulePath = readonly number[];

export type ExternalFunctionModule = {
  readonly kind: "external";
  readonly path: FunctionModulePath;
  readonly id?: string;
  readonly src: string;
  readonly export?: string;
  readonly sourcePath: string;
  readonly location?: SourceLocation;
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
      collectModules(child.children, childIdentity, sourcePath, modules);
      continue;
    }

    if (child.source.kind === "external") {
      modules.push({
        ...child.source,
        path: childIdentity,
        sourcePath: child.location?.sourcePath ?? sourcePath,
        ...(child.location?.sourcePath && { location: child.location }),
        ...(child.id !== undefined && { id: child.id }),
      });
    }
  }
}
