import { randomUUID } from "node:crypto";
import { createContext, type Context } from "./context.js";
import { createNodeRegistry, type NodeRegistry } from "./node-registry.js";
import {
  createSequentialScheduler,
  type SequentialScheduler,
} from "./sequential-scheduler.js";
import { createTaskRegistry, type TaskRegistry } from "./task-registry.js";

export type WorkflowInstance = {
  readonly kind: "workflow";
  readonly instanceId: string;
  readonly sourcePath: string;
  readonly context: Context;
  readonly registry: NodeRegistry;
  readonly tasks: TaskRegistry;
  readonly scheduler: SequentialScheduler;
};

export type ScopeInstance = {
  readonly kind: "scope";
  readonly instanceId: string;
  readonly nodeId?: string;
  readonly parent: ContainerInstance;
  readonly context: Context;
  readonly registry: NodeRegistry;
  readonly tasks: TaskRegistry;
  readonly scheduler: SequentialScheduler;
};

export type ContainerInstance = WorkflowInstance | ScopeInstance;

export function createWorkflowInstance(sourcePath: string): WorkflowInstance {
  const instanceId = randomUUID();
  const registry = createNodeRegistry();
  const context = createContext();
  const tasks = createTaskRegistry(instanceId, registry);

  return {
    kind: "workflow",
    instanceId,
    sourcePath,
    context,
    registry,
    tasks,
    scheduler: createSequentialScheduler(context, registry, tasks),
  };
}

export function createScopeInstance(
  parent: ContainerInstance,
  nodeId?: string,
): ScopeInstance {
  const instanceId = randomUUID();
  const registry = createNodeRegistry();
  const context = createContext();
  const tasks = createTaskRegistry(instanceId, registry);
  const scheduler = createSequentialScheduler(context, registry, tasks);

  if (nodeId === undefined) {
    return {
      kind: "scope",
      instanceId,
      parent,
      context,
      registry,
      tasks,
      scheduler,
    };
  }

  return {
    kind: "scope",
    instanceId,
    nodeId,
    parent,
    context,
    registry,
    tasks,
    scheduler,
  };
}
