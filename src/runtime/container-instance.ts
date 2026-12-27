import { randomUUID } from "node:crypto";
import { createContext, type Context } from "./context.js";

export type WorkflowInstance = {
  readonly kind: "workflow";
  readonly instanceId: string;
  readonly sourcePath: string;
  readonly context: Context;
};

export type ScopeInstance = {
  readonly kind: "scope";
  readonly instanceId: string;
  readonly nodeId?: string;
  readonly parent: ContainerInstance;
  readonly context: Context;
};

export type ContainerInstance = WorkflowInstance | ScopeInstance;

export function createWorkflowInstance(sourcePath: string): WorkflowInstance {
  return {
    kind: "workflow",
    instanceId: randomUUID(),
    sourcePath,
    context: createContext(),
  };
}

export function createScopeInstance(
  parent: ContainerInstance,
  nodeId?: string,
): ScopeInstance {
  if (nodeId === undefined) {
    return {
      kind: "scope",
      instanceId: randomUUID(),
      parent,
      context: createContext(),
    };
  }

  return {
    kind: "scope",
    instanceId: randomUUID(),
    nodeId,
    parent,
    context: createContext(),
  };
}
