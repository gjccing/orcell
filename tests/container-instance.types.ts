import type {
  ContainerInstance,
  ScopeInstance,
  WorkflowInstance,
} from "../src/runtime/container-instance.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../src/runtime/container-instance.js";

const workflow: WorkflowInstance = createWorkflowInstance("main.xml");
const scope: ScopeInstance = createScopeInstance(workflow, "request");
const nested: ScopeInstance = createScopeInstance(scope);
const containerFromWorkflow: ContainerInstance = workflow;
const containerFromScope: ContainerInstance = scope;

const workflowWithoutParent: WorkflowInstance = {
  kind: "workflow",
  instanceId: "workflow-id",
  sourcePath: "main.xml",
};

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

void nested;
void containerFromWorkflow;
void containerFromScope;
void workflowWithoutParent;
void readContainer;
void scopeWithoutParent;
