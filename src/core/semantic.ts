import { cellReturnPath, resolveReturnPath } from "../runtime/path.js";
import { containerScopes, isRootContainer, walkContainers, walkWorkflowContainers } from "./container.js";
import type { Container, ContainerNode, NestedContainer, OutputNode, Step, Workflow } from "./types.js";

function isSelfOrAncestor(target: readonly string[], from: readonly string[]): boolean {
  return target.length <= from.length && target.every((name, index) => name === from[index]);
}

function segmentName(kind: string, name: string): void {
  if (!name || name.includes("/") || name === "." || name === "..") {
    throw new Error(`<${kind} name="${name}"> is not a valid path segment`);
  }
}

function singleLine(kind: string, noun: string, text: string): void {
  if (!text) throw new Error(`<${kind}> requires a ${noun}`);
  if (/[\r\n]/.test(text)) {
    const label = kind === "goto" ? "Goto" : kind === "exit" ? "Exit" : kind === "output" ? "Output" : "Input";
    throw new Error(`${label} ${noun} must be a single line`);
  }
}

function assertOutput(container: Container, output: OutputNode): void {
  const expected = container.identity.path;
  if (output.identity.path !== expected) {
    throw new Error(`Output identity path '${output.identity.path}' does not match '${expected}'`);
  }
  if (output.identity.scopes.length !== containerScopes(container).length
    || output.identity.scopes.some((name, index) => name !== containerScopes(container)[index])) {
    throw new Error(`Output identity scopes do not match the enclosing container`);
  }
  singleLine("output", "expression", output.expression);
}

function assertStep(step: Step): void {
  segmentName("step", step.name);
  if (!step.executor) throw new Error(`Step '${step.name}' requires an executor`);
  if (step.config.executor !== step.executor) {
    throw new Error(`Step '${step.name}' executor '${step.executor}' does not match its configuration`);
  }
}

interface WalkState {
  steps: Map<string, Step>;
  scopes: Set<string>;
  inputs: Set<string>;
  gotos: { target: string; scopes: readonly string[] }[];
}

function assertContainerIdentity(container: Container): void {
  if (container.mode !== "sequential" && container.mode !== "parallel") {
    const label = isRootContainer(container) ? "Workflow" : `Scope '${container.name}'`;
    throw new Error(`${label} has an unsupported execution mode '${container.mode}'`);
  }
  if (container.join !== undefined && container.join !== "all" && container.join !== "race") {
    throw new Error(`Container '${container.identity.path}' has an invalid join '${container.join}'`);
  }
  if (container.join !== undefined && container.mode !== "parallel") {
    throw new Error(`Container '${container.identity.path}' join requires mode="parallel"`);
  }
  if (container.mode === "parallel") {
    for (const node of container.nodes) {
      if (node.type === "goto" || node.type === "exit") {
        throw new Error(`Parallel container '${container.identity.path}' cannot contain a direct <${node.type}>`);
      }
    }
  }
  if (isRootContainer(container)) {
    if (container.identity.path !== "/") {
      throw new Error(`Workflow identity path '${container.identity.path}' does not match '/'`);
    }
    if (container.identity.name !== undefined) {
      throw new Error("Workflow root container must not have a scope name");
    }
    return;
  }
  segmentName("scope", container.name);
  const path = cellReturnPath(container.identity.scopes, container.name);
  if (container.identity.path !== path) {
    throw new Error(`Scope '${container.name}' identity path '${container.identity.path}' does not match '${path}'`);
  }
}

function validateContainer(container: Container, state: WalkState): void {
  assertContainerIdentity(container);
  const scopes = containerScopes(container);
  const root = isRootContainer(container);
  if (!container.trigger) throw new Error(`Container '${container.identity.path}' requires a trigger`);
  if (container.triggerConfig === null || typeof container.triggerConfig !== "object" || Array.isArray(container.triggerConfig)) {
    throw new Error(`Container '${container.identity.path}' trigger-config must be a JSON object`);
  }
  if (container.runs !== "unlimited" && (!Number.isSafeInteger(container.runs) || container.runs < 1)) {
    throw new Error(`Container '${container.identity.path}' runs must be a positive integer or unlimited`);
  }
  if (container.lifetime !== undefined && (!Number.isSafeInteger(container.lifetime) || container.lifetime < 1)) {
    throw new Error(`Container '${container.identity.path}' lifetime must be a positive integer`);
  }
  if (container.timeout !== undefined && (!Number.isSafeInteger(container.timeout) || container.timeout < 1)) {
    throw new Error(`Container '${container.identity.path}' timeout must be a positive integer`);
  }
  if (!Number.isSafeInteger(container.concurrency) || container.concurrency < 1) {
    throw new Error(`Container '${container.identity.path}' concurrency must be a positive integer`);
  }
  if (container.output) assertOutput(container, container.output);
  for (const node of container.nodes) {
    if (node.type === "description") continue;
    if (node.type === "input") {
      segmentName("input", node.name);
      if (state.inputs.has(node.name)) throw new Error(`Input name '${node.name}' is not unique`);
      state.inputs.add(node.name);
      singleLine("input", "expression", node.expression);
      continue;
    }
    if (node.type === "goto") {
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
      validateNestedContainer(node, scopes, state);
      continue;
    }
    const unknown: never = node;
    throw new Error(`Unsupported workflow node '${(unknown as ContainerNode).type}'`);
  }
}

function containerAt(workflow: Workflow, scopes: readonly string[]): Container {
  if (scopes.length === 0) return workflow.root;
  let found: Container | undefined;
  walkContainers(workflow.root, ({ container, scopes: containerScopes }) => {
    if (!found && containerScopes.length === scopes.length && containerScopes.every((name, index) => name === scopes[index])) {
      found = container;
    }
  });
  if (!found) throw new Error(`Container '/${scopes.join("/")}' was not found`);
  return found;
}

function crossesParallelBoundary(workflow: Workflow, from: readonly string[], target: readonly string[]): boolean {
  if (containerAt(workflow, target).mode === "parallel") return true;
  if (from.length === target.length && from.every((name, index) => name === target[index])) {
    return false;
  }
  for (let length = target.length + 1; length <= from.length; length += 1) {
    if (containerAt(workflow, from.slice(0, length)).mode === "parallel") return true;
  }
  return false;
}

function crossesConcurrentBoundary(workflow: Workflow, from: readonly string[], target: readonly string[]): boolean {
  if (from.length === target.length && from.every((name, index) => name === target[index])) return false;
  for (let length = target.length; length <= from.length; length += 1) {
    if (containerAt(workflow, from.slice(0, length)).concurrency > 1) return true;
  }
  return false;
}

function validateNestedContainer(container: NestedContainer, enclosing: readonly string[], state: WalkState): void {
  segmentName("scope", container.name);
  if (container.isolated !== true && container.isolated !== false) {
    throw new Error(`Scope '${container.name}' has an invalid isolated flag`);
  }
  if (state.scopes.has(container.name)) throw new Error(`Scope name '${container.name}' is not unique`);
  state.scopes.add(container.name);
  if (container.identity.scopes.length !== enclosing.length
    || container.identity.scopes.some((name, index) => name !== enclosing[index])) {
    throw new Error(`Scope '${container.name}' identity scopes do not match the enclosing container`);
  }
  validateContainer(container, state);
}

/** Name, path, scope, goto, and model-consistency checks on a parsed workflow. */
export function validateWorkflowSemantics(workflow: Workflow): void {
  const state: WalkState = { steps: new Map(), scopes: new Set(), inputs: new Set(), gotos: [] };
  validateContainer(workflow.root, state);
  for (const goto of state.gotos) {
    const address = resolveReturnPath(goto.target, goto.scopes);
    const step = state.steps.get(address);
    if (!step) throw new Error(`Goto target '${goto.target}' was not found`);
    if (!isSelfOrAncestor(step.identity.scopes, goto.scopes)) {
      throw new Error(`Goto target '${goto.target}' is not a direct step of this container or an ancestor`);
    }
    if (crossesParallelBoundary(workflow, goto.scopes, step.identity.scopes)) {
      throw new Error(`Goto target '${goto.target}' crosses a parallel container boundary`);
    }
    if (crossesConcurrentBoundary(workflow, goto.scopes, step.identity.scopes)) {
      throw new Error(`Goto target '${goto.target}' crosses a concurrent container boundary`);
    }
  }
  walkWorkflowContainers(workflow, ({ container }) => {
    if (!container.output) return;
    if (state.steps.has(container.identity.path)) {
      throw new Error(`Container output path '${container.identity.path}' conflicts with a step return`);
    }
  });
}
