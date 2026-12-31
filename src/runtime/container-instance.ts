import type { RuntimeOwner } from "./runtime-binding.js";
import type { DefinitionInfo, Trace } from "./observability.js";
import { randomUUID } from "node:crypto";
import { createContext, type Context } from "./context.js";
import {
  createContainerLifecycle,
  type ContainerLifecycle,
  type ContainerStatus,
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

function closedOwner(instanceId: string, status: ContainerStatus): RuntimeOwner {
  return {
    instanceId,
    lifecycle: { getStatus: () => status },
    get scheduler(): never { throw new Error("Container has ended"); },
    get resources(): never { throw new Error("Container has ended"); },
  };
}

function createContainer(trace?: Trace, parentId?: string, definition?: DefinitionInfo) {
  const instanceId = randomUUID();
  const registry = createNodeRegistry();
  const context = createContext();
  const tasks = createTaskRegistry(instanceId, registry, trace);
  const observation = trace?.container(instanceId, parentId, definition);
  const resources = createResourceRegistry(observation);
  let owner: RuntimeOwner;
  const scheduler = createSequentialScheduler(context, registry, tasks, () => owner);
  const lifecycle = createContainerLifecycle(scheduler, tasks, resources, observation,
    status => { owner = closedOwner(instanceId, status); });
  owner = { instanceId, scheduler, resources, lifecycle };
  return { instanceId, context, registry, tasks, scheduler, resources, lifecycle, ...(trace && { trace }) };
}

export function createWorkflowInstance(
  sourcePath: string,
  trace?: Trace,
  parentInstanceId?: string,
  definitionIdentity?: string,
): WorkflowInstance {
  const container = createContainer(trace, parentInstanceId,
    definitionIdentity ? { sourcePath, definitionIdentity } : undefined);
  if (parentInstanceId === undefined) trace?.attach(container.lifecycle);
  return { kind: "workflow", sourcePath, ...container };
}

export function createScopeInstance(
  parent: ContainerInstance,
  nodeId?: string,
): ScopeInstance {
  return {
    kind: "scope",
    ...(nodeId !== undefined && { nodeId }),
    parent,
    ...createContainer(parent.trace, parent.instanceId),
  };
}
