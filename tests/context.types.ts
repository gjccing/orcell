import type { Context, ContextSnapshot } from "../src/runtime/context.js";
import { createContext } from "../src/runtime/context.js";
import type {
  ScopeInstance,
  WorkflowInstance,
} from "../src/runtime/container-instance.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../src/runtime/container-instance.js";

const context: Context = createContext();
const snapshot: ContextSnapshot = context.snapshot();
const workflow: WorkflowInstance = createWorkflowInstance("main.xml");
const scope: ScopeInstance = createScopeInstance(workflow, "process");

const workflowContext: Context = workflow.context;
const scopeContext: Context = scope.context;

context.setInput("value", snapshot.input.value);
context.setNodeResult("calculate", snapshot.nodes.calculate);

// @ts-expect-error ContextSnapshot.input is required
const snapshotWithoutInput: ContextSnapshot = {
  nodes: {},
};

void workflowContext;
void scopeContext;
void snapshotWithoutInput;
