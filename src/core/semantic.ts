import { cellReturnPath, resolveReturnPath } from "./path.js";
import type { Scope, Step, Workflow, WorkflowNode } from "./types.js";

function segmentName(kind: string, name: string): void {
  if (!name || name.includes("/") || name === "." || name === "..") {
    throw new Error(`<${kind} name="${name}"> is not a valid path segment`);
  }
}

function singleLine(kind: string, noun: string, text: string): void {
  if (!text) throw new Error(`<${kind}> requires a ${noun}`);
  if (/[\r\n]/.test(text)) {
    const label = kind === "goto" ? "Goto" : kind === "exit" ? "Exit" : "Input";
    throw new Error(`${label} ${noun} must be a single line`);
  }
}

function assertStep(step: Step): void {
  segmentName(step.executor === "code" ? "code" : "llm", step.name);
  if (step.config.executor !== step.executor) {
    throw new Error(`Step '${step.name}' executor '${step.executor}' does not match its configuration`);
  }
  if (step.executor === "llm" && step.config.executor === "llm" && !step.config.model) {
    throw new Error(`<llm name="${step.name}"> requires @model`);
  }
  if (step.executor === "code" && (step.output !== undefined || step.retry !== undefined)) {
    throw new Error(`Step '${step.name}' cannot declare an LLM output contract or retry policy`);
  }
}

interface WalkState {
  steps: Map<string, Step>;
  scopes: Set<string>;
  inputs: Set<string>;
  gotos: { target: string; scopes: readonly string[] }[];
}

function walk(nodes: readonly WorkflowNode[], scopes: readonly string[], root: boolean, state: WalkState): void {
  for (const node of nodes) {
    if (node.type === "description") continue;
    if (node.type === "input") {
      segmentName("input", node.name);
      if (state.inputs.has(node.name)) throw new Error(`Input name '${node.name}' is not unique`);
      state.inputs.add(node.name);
      singleLine("input", "expression", node.expression);
      continue;
    }
    if (node.type === "goto") {
      if (!root) throw new Error("<goto> stays on the workflow");
      singleLine("goto", "condition", node.condition);
      state.gotos.push({ target: node.target, scopes: node.identity.scopes });
      continue;
    }
    if (node.type === "exit") {
      singleLine("exit", "condition", node.condition);
      if (node.stop !== "scope" && node.stop !== "all") throw new Error(`<exit> has an invalid stop '${node.stop}'`);
      continue;
    }
    if (node.type === "step") {
      assertStep(node);
      if ([...state.steps.values()].some((step) => step.name === node.name)) {
        throw new Error(`Cell name '${node.name}' is not unique`);
      }
      const expected = cellReturnPath(scopes, node.name);
      if (node.identity.path !== expected) {
        throw new Error(`Step '${node.name}' identity path '${node.identity.path}' does not match '${expected}'`);
      }
      state.steps.set(expected, node);
      continue;
    }
    if (node.type === "scope") {
      assertScope(node, scopes, state);
      continue;
    }
    const unknown: never = node;
    throw new Error(`Unsupported workflow node '${(unknown as WorkflowNode).type}'`);
  }
}

function assertScope(scope: Scope, enclosing: readonly string[], state: WalkState): void {
  segmentName("scope", scope.name);
  if (state.scopes.has(scope.name)) throw new Error(`Scope name '${scope.name}' is not unique`);
  state.scopes.add(scope.name);
  if (scope.mode !== "sequential") throw new Error(`Scope '${scope.name}' has an unsupported execution mode '${scope.mode}'`);
  const path = cellReturnPath(enclosing, scope.name);
  if (scope.identity.path !== path) {
    throw new Error(`Scope '${scope.name}' identity path '${scope.identity.path}' does not match '${path}'`);
  }
  walk(scope.nodes, [...enclosing, scope.name], false, state);
}

/** Name, path, scope, goto, and model-consistency checks on a parsed workflow. */
export function validateWorkflowSemantics(workflow: Workflow): void {
  if (workflow.mode !== "sequential") {
    throw new Error(`Workflow has an unsupported execution mode '${workflow.mode}'`);
  }
  if (workflow.identity.path !== "/") {
    throw new Error(`Workflow identity path '${workflow.identity.path}' does not match '/'`);
  }
  const state: WalkState = { steps: new Map(), scopes: new Set(), inputs: new Set(), gotos: [] };
  walk(workflow.nodes, [], true, state);
  for (const goto of state.gotos) {
    const address = resolveReturnPath(goto.target, goto.scopes);
    if (!state.steps.has(address)) throw new Error(`Goto target '${goto.target}' was not found`);
  }
}
