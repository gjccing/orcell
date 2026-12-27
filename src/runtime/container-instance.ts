import { randomUUID } from "node:crypto";
import { createContext, type Context } from "./context.js";
import { createNodeRegistry, type NodeRegistry } from "./node-registry.js";

export type WorkflowInstance = {
  readonly kind: "workflow";
  readonly instanceId: string;
  readonly sourcePath: string;
  readonly context: Context;
  readonly registry: NodeRegistry;
};

export type ScopeInstance = {
  readonly kind: "scope";
  readonly instanceId: string;
  readonly nodeId?: string;
  readonly parent: ContainerInstance;
  readonly context: Context;
  readonly registry: NodeRegistry;
};

export type ContainerInstance = WorkflowInstance | ScopeInstance;

export function createWorkflowInstance(sourcePath: string): WorkflowInstance {
  return {
    kind: "workflow",
    instanceId: randomUUID(),
    sourcePath,
    context: createContext(),
    registry: createNodeRegistry(),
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
      registry: createNodeRegistry(),
    };
  }

  return {
    kind: "scope",
    instanceId: randomUUID(),
    nodeId,
    parent,
    context: createContext(),
    registry: createNodeRegistry(),
  };
}
