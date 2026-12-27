import type {
  ContainerInstance,
  ScopeInstance,
  WorkflowInstance,
} from "../src/runtime/container-instance.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../src/runtime/container-instance.js";
import { createContext } from "../src/runtime/context.js";
import { createNodeRegistry } from "../src/runtime/node-registry.js";
import type { NodeRegistry } from "../src/runtime/node-registry.js";
import { createTaskRegistry } from "../src/runtime/task-registry.js";
import type { TaskRegistry } from "../src/runtime/task-registry.js";
import { createSequentialScheduler } from "../src/runtime/sequential-scheduler.js";
import type { SequentialScheduler } from "../src/runtime/sequential-scheduler.js";
import { createContainerLifecycle } from "../src/runtime/container-lifecycle.js";
import type { ContainerLifecycle } from "../src/runtime/container-lifecycle.js";
import { createResourceRegistry } from "../src/runtime/resource-registry.js";
import type { ResourceRegistry } from "../src/runtime/resource-registry.js";

const workflow: WorkflowInstance = createWorkflowInstance("main.xml");
const scope: ScopeInstance = createScopeInstance(workflow, "request");
const nested: ScopeInstance = createScopeInstance(scope);
const containerFromWorkflow: ContainerInstance = workflow;
const containerFromScope: ContainerInstance = scope;

const workflowWithoutParent: WorkflowInstance = {
  kind: "workflow",
  instanceId: "workflow-id",
  sourcePath: "main.xml",
  context: createContext(),
  registry: createNodeRegistry(),
  tasks: createTaskRegistry("workflow-id", createNodeRegistry()),
  scheduler: createSequentialScheduler(
    createContext(),
    createNodeRegistry(),
    createTaskRegistry("workflow-id", createNodeRegistry()),
  ),
  resources: createResourceRegistry(),
  lifecycle: createContainerLifecycle(
    createSequentialScheduler(
      createContext(),
      createNodeRegistry(),
      createTaskRegistry("workflow-id", createNodeRegistry()),
    ),
    createTaskRegistry("workflow-id", createNodeRegistry()),
    createResourceRegistry(),
  ),
};

const workflowRegistry: NodeRegistry = workflow.registry;
const scopeRegistry: NodeRegistry = scope.registry;
const workflowTasks: TaskRegistry = workflow.tasks;
const scopeTasks: TaskRegistry = scope.tasks;
const workflowScheduler: SequentialScheduler = workflow.scheduler;
const scopeScheduler: SequentialScheduler = scope.scheduler;
const workflowLifecycle: ContainerLifecycle = workflow.lifecycle;
const scopeLifecycle: ContainerLifecycle = scope.lifecycle;
const workflowResources: ResourceRegistry = workflow.resources;
const scopeResources: ResourceRegistry = scope.resources;

function readContainer(instance: ContainerInstance): string {
  if (instance.kind === "workflow") {
    return instance.sourcePath;
  }
  return instance.parent.instanceId;
}

// @ts-expect-error WorkflowInstance does not have a parent
workflow.parent;

// @ts-expect-error WorkflowInstance does not have a nodeId
workflow.nodeId;

// @ts-expect-error ScopeInstance requires a parent
const scopeWithoutParent: ScopeInstance = {
  kind: "scope",
  instanceId: "scope-id",
  context: createContext(),
};

// @ts-expect-error WorkflowInstance.instanceId is readonly
workflow.instanceId = "changed";

// @ts-expect-error WorkflowInstance.sourcePath is readonly
workflow.sourcePath = "other.xml";

// @ts-expect-error ScopeInstance.instanceId is readonly
scope.instanceId = "changed";

// @ts-expect-error ScopeInstance.nodeId is readonly
scope.nodeId = "other";

// @ts-expect-error ScopeInstance.parent is readonly
scope.parent = workflow;

// @ts-expect-error WorkflowInstance.context is readonly
workflow.context = createContext();

// @ts-expect-error ScopeInstance.context is readonly
scope.context = createContext();

// @ts-expect-error WorkflowInstance.registry is readonly
workflow.registry = createNodeRegistry();

// @ts-expect-error ScopeInstance.registry is readonly
scope.registry = createNodeRegistry();

// @ts-expect-error WorkflowInstance.tasks is readonly
workflow.tasks = createTaskRegistry("workflow-id", createNodeRegistry());

// @ts-expect-error ScopeInstance.tasks is readonly
scope.tasks = createTaskRegistry("scope-id", createNodeRegistry());

// @ts-expect-error WorkflowInstance.scheduler is readonly
workflow.scheduler = createSequentialScheduler(
  createContext(),
  createNodeRegistry(),
  createTaskRegistry("workflow-id", createNodeRegistry()),
);

// @ts-expect-error ScopeInstance.scheduler is readonly
scope.scheduler = createSequentialScheduler(
  createContext(),
  createNodeRegistry(),
  createTaskRegistry("scope-id", createNodeRegistry()),
);

// @ts-expect-error WorkflowInstance.resources is readonly
workflow.resources = createResourceRegistry();

// @ts-expect-error ScopeInstance.resources is readonly
scope.resources = createResourceRegistry();

// @ts-expect-error WorkflowInstance.lifecycle is readonly
workflow.lifecycle = createContainerLifecycle(
  createSequentialScheduler(
    createContext(),
    createNodeRegistry(),
    createTaskRegistry("workflow-id", createNodeRegistry()),
  ),
  createTaskRegistry("workflow-id", createNodeRegistry()),
  createResourceRegistry(),
);

// @ts-expect-error ScopeInstance.lifecycle is readonly
scope.lifecycle = createContainerLifecycle(
  createSequentialScheduler(
    createContext(),
    createNodeRegistry(),
    createTaskRegistry("scope-id", createNodeRegistry()),
  ),
  createTaskRegistry("scope-id", createNodeRegistry()),
  createResourceRegistry(),
);

void nested;
void containerFromWorkflow;
void containerFromScope;
void workflowWithoutParent;
void workflowRegistry;
void scopeRegistry;
void workflowTasks;
void scopeTasks;
void workflowScheduler;
void scopeScheduler;
void workflowLifecycle;
void scopeLifecycle;
void workflowResources;
void scopeResources;
void readContainer;
void scopeWithoutParent;
