import { randomUUID } from "node:crypto";
import { createContext, type Context } from "./context.js";
import {
  createContainerLifecycle,
  type ContainerLifecycle,
} from "./container-lifecycle.js";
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
  readonly lifecycle: ContainerLifecycle;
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
  readonly lifecycle: ContainerLifecycle;
};

export type ContainerInstance = WorkflowInstance | ScopeInstance;

export function createWorkflowInstance(sourcePath: string): WorkflowInstance {
  const instanceId = randomUUID();
  const registry = createNodeRegistry();
  const context = createContext();
  const tasks = createTaskRegistry(instanceId, registry);
  const scheduler = createSequentialScheduler(context, registry, tasks);

  return {
    kind: "workflow",
    instanceId,
    sourcePath,
    context,
    registry,
    tasks,
    scheduler,
    lifecycle: createContainerLifecycle(scheduler, tasks),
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
  const lifecycle = createContainerLifecycle(scheduler, tasks);

  if (nodeId === undefined) {
    return {
      kind: "scope",
      instanceId,
      parent,
      context,
      registry,
      tasks,
      scheduler,
      lifecycle,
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
    lifecycle,
  };
}
