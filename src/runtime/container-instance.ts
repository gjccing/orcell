import { randomUUID } from "node:crypto";

export type WorkflowInstance = {
  readonly kind: "workflow";
  readonly instanceId: string;
  readonly sourcePath: string;
};

export type ScopeInstance = {
  readonly kind: "scope";
  readonly instanceId: string;
  readonly nodeId?: string;
  readonly parent: ContainerInstance;
};

export type ContainerInstance = WorkflowInstance | ScopeInstance;

export function createWorkflowInstance(sourcePath: string): WorkflowInstance {
  return {
    kind: "workflow",
    instanceId: randomUUID(),
    sourcePath,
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
    };
  }

  return {
    kind: "scope",
    instanceId: randomUUID(),
    nodeId,
    parent,
  };
}
