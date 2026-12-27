import type { InputValues } from "../src/runtime/input-output.js";
import type {
  NodeCallable,
  NodeRegistry,
  RegisteredNode,
} from "../src/runtime/node-registry.js";
import { createNodeRegistry } from "../src/runtime/node-registry.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../src/runtime/container-instance.js";

const registry: NodeRegistry = createNodeRegistry();
const execute: NodeCallable = async (_supplied: InputValues) => 1;
const executeWithSignal: NodeCallable = async (
  _supplied: InputValues,
  _signal: AbortSignal,
) => 1;
const step: RegisteredNode = {
  key: "step-1",
  id: "calculate",
  kind: "step",
  execute,
};
const anonymous: RegisteredNode = {
  key: "anon-1",
  kind: "scope",
  execute,
};

registry.register(step);
registry.register(anonymous);

const byKey: RegisteredNode | undefined = registry.getByKey("step-1");
const byId: RegisteredNode | undefined = registry.getById("calculate");
const listed: readonly RegisteredNode[] = registry.list();

const workflow = createWorkflowInstance("main.xml");
const scope = createScopeInstance(workflow, "process");
const workflowRegistry: NodeRegistry = workflow.registry;
const scopeRegistry: NodeRegistry = scope.registry;

void byKey;
void byId;
void listed;
void workflowRegistry;
void scopeRegistry;
void executeWithSignal;

// @ts-expect-error RegisteredNode.kind must be step or scope
const invalidKind: RegisteredNode = { key: "x", kind: "task", execute };

// @ts-expect-error RegisteredNode requires execute
const missingExecute: RegisteredNode = { key: "x", kind: "step" };

// @ts-expect-error NodeRegistry.list returns readonly nodes
registry.list().push(step);

void invalidKind;
void missingExecute;
