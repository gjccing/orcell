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
};

const workflowRegistry: NodeRegistry = workflow.registry;
const scopeRegistry: NodeRegistry = scope.registry;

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

void nested;
void containerFromWorkflow;
void containerFromScope;
void workflowWithoutParent;
void workflowRegistry;
void scopeRegistry;
void readContainer;
void scopeWithoutParent;
