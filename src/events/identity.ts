import { randomUUID } from "node:crypto";
import type { NodeIdentity } from "../core/types.js";

/** Stable node id for one workflow revision. Named nodes use their path. Unnamed nodes use structural position. */
export function stableNodeId(identity: NodeIdentity, kind: string): string {
  if (identity.name) return identity.path;
  return `${identity.path}#${kind}#${identity.index}`;
}

export function newRunId(): string {
  return randomUUID();
}

export function newVisitId(): string {
  return randomUUID();
}

export function newAttemptId(): string {
  return randomUUID();
}

export function newContainerExecutionId(): string {
  return randomUUID();
}

export function newContainerInstanceId(): string {
  return randomUUID();
}

export function newWorkerId(): string {
  return randomUUID();
}

export function newInvocationId(): string {
  return randomUUID();
}

export function newAssignmentId(): string {
  return randomUUID();
}

export function newBranchId(): string {
  return randomUUID();
}

export function loggedScope(scopes: readonly string[]): string {
  return scopes.length ? `/${scopes.join("/")}` : "/";
}
