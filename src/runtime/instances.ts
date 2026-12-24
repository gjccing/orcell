import type { WorkflowContext } from "./context.js";
import { StateConflictError } from "./errors.js";

export interface InstanceCommit {
  owner: string;
  context: WorkflowContext;
  base: ReadonlyMap<string, number>;
  isolated: boolean;
}

/** Commit one concurrent instance onto the parent context. Isolated instances export output only. */
export function commitInstanceContext(parent: WorkflowContext, commit: InstanceCommit): void {
  if (commit.isolated) return;
  const touched = new Set([...commit.context.recordedWrites().keys(), ...commit.context.recordedReads()]);
  for (const address of touched) {
    const expected = commit.base.get(address) ?? 0;
    if (parent.versionOf(address) !== expected) {
      throw new StateConflictError(displayAddress(address), [commit.owner]);
    }
  }
  parent.applyWrites(commit.context.recordedWrites());
  parent.absorbReturns(commit.context);
  parent.absorbReads(commit.context);
}

function displayAddress(address: string): string {
  const split = address.indexOf("\0");
  if (split === -1) return address;
  const scope = address.slice(0, split);
  const key = address.slice(split + 1);
  return scope ? `/${scope}/${key}` : key;
}
