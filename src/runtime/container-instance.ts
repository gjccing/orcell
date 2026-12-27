import { randomUUID } from "node:crypto";
import { createContext, type Context } from "./context.js";
import {
  createContainerLifecycle,
  type ContainerLifecycle,
} from "./container-lifecycle.js";
import { createNodeRegistry, type NodeRegistry } from "./node-registry.js";
import {
  createResourceRegistry,
  type ResourceRegistry,
} from "./resource-registry.js";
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
  readonly resources: ResourceRegistry;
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
  readonly resources: ResourceRegistry;
  readonly lifecycle: ContainerLifecycle;
};

export type ContainerInstance = WorkflowInstance | ScopeInstance;

export function createWorkflowInstance(sourcePath: string): WorkflowInstance {
  const instanceId = randomUUID();
  const registry = createNodeRegistry();
  const context = createContext();
  const tasks = createTaskRegistry(instanceId, registry);
  const resources = createResourceRegistry();
  let lifecycle: ContainerLifecycle;
  const scheduler = createSequentialScheduler(
    context,
    registry,
    tasks,
    () => ({
      instanceId,
      scheduler,
      resources,
      lifecycle,
    }),
  );
  lifecycle = createContainerLifecycle(scheduler, tasks, resources);

  return {
    kind: "workflow",
    instanceId,
    sourcePath,
    context,
    registry,
    tasks,
    scheduler,
    resources,
    lifecycle,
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
  const resources = createResourceRegistry();
  let lifecycle: ContainerLifecycle;
  const scheduler = createSequentialScheduler(
    context,
    registry,
    tasks,
    () => ({
      instanceId,
      scheduler,
      resources,
      lifecycle,
    }),
  );
  lifecycle = createContainerLifecycle(scheduler, tasks, resources);

  if (nodeId === undefined) {
    return {
      kind: "scope",
      instanceId,
      parent,
      context,
      registry,
      tasks,
      scheduler,
      resources,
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
    resources,
    lifecycle,
  };
}
