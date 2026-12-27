import { randomUUID } from "node:crypto";
import { createContext, type Context } from "./context.js";
import { createNodeRegistry, type NodeRegistry } from "./node-registry.js";
import { createTaskRegistry, type TaskRegistry } from "./task-registry.js";

export type WorkflowInstance = {
  readonly kind: "workflow";
  readonly instanceId: string;
  readonly sourcePath: string;
  readonly context: Context;
  readonly registry: NodeRegistry;
  readonly tasks: TaskRegistry;
};

export type ScopeInstance = {
  readonly kind: "scope";
  readonly instanceId: string;
  readonly nodeId?: string;
  readonly parent: ContainerInstance;
  readonly context: Context;
  readonly registry: NodeRegistry;
  readonly tasks: TaskRegistry;
};

export type ContainerInstance = WorkflowInstance | ScopeInstance;

export function createWorkflowInstance(sourcePath: string): WorkflowInstance {
  const instanceId = randomUUID();
  const registry = createNodeRegistry();

  return {
    kind: "workflow",
    instanceId,
    sourcePath,
    context: createContext(),
    registry,
    tasks: createTaskRegistry(instanceId, registry),
  };
}

export function createScopeInstance(
  parent: ContainerInstance,
  nodeId?: string,
): ScopeInstance {
  const instanceId = randomUUID();
  const registry = createNodeRegistry();
  const tasks = createTaskRegistry(instanceId, registry);

  if (nodeId === undefined) {
    return {
      kind: "scope",
      instanceId,
      parent,
      context: createContext(),
      registry,
      tasks,
    };
  }

  return {
    kind: "scope",
    instanceId,
    nodeId,
    parent,
    context: createContext(),
    registry,
    tasks,
  };
}
