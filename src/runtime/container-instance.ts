import type { Trace } from "./observability.js";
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
  readonly trace?: Trace;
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
  readonly trace?: Trace;
  readonly context: Context;
  readonly registry: NodeRegistry;
  readonly tasks: TaskRegistry;
  readonly scheduler: SequentialScheduler;
  readonly resources: ResourceRegistry;
  readonly lifecycle: ContainerLifecycle;
};

export type ContainerInstance = WorkflowInstance | ScopeInstance;

export function createWorkflowInstance(sourcePath: string, trace?: Trace): WorkflowInstance {
  const instanceId = randomUUID();
  const registry = createNodeRegistry();
  const context = createContext();
  const tasks = createTaskRegistry(instanceId, registry, trace);
  const observation = trace?.container(instanceId);
  const resources = createResourceRegistry(observation);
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
  lifecycle = createContainerLifecycle(scheduler, tasks, resources, observation);

  trace?.attach(lifecycle);
  return {
    kind: "workflow",
    ...(trace && { trace }),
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
  const trace = parent.trace;
  const instanceId = randomUUID();
  const registry = createNodeRegistry();
  const context = createContext();
  const tasks = createTaskRegistry(instanceId, registry, trace);
  const observation = trace?.container(instanceId, parent.instanceId);
  const resources = createResourceRegistry(observation);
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
  lifecycle = createContainerLifecycle(scheduler, tasks, resources, observation);

  return {
    kind: "scope",
    instanceId,
    ...(nodeId !== undefined && { nodeId }),
    ...(trace && { trace }),
    parent,
    context,
    registry,
    tasks,
    scheduler,
    resources,
    lifecycle,
  };
}
