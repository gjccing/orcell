import type {
  Container,
  ContainerNode,
  InputNode,
  NestedContainer,
  OutputNode,
  RootContainer,
  Step,
  Workflow,
} from "./types.js";

export function isRootContainer(container: Container): container is RootContainer {
  return container.type === "workflow";
}

/** Scope names from the root to this container. The root container contributes no name. */
export function containerScopes(container: Container): string[] {
  if (container.type === "workflow") return [];
  return [...container.identity.scopes, container.name];
}

export interface ContainerVisit {
  container: Container;
  /** Scope names of this container. Empty at the root. */
  scopes: readonly string[];
  parent?: Container;
}

/** Depth-first walk of a container and every nested container, in document order. */
export function walkContainers(
  container: Container,
  visit: (entry: ContainerVisit) => void,
  parent?: Container,
): void {
  const scopes = containerScopes(container);
  visit({ container, scopes, parent });
  for (const node of container.nodes) {
    if (node.type === "scope") walkContainers(node, visit, container);
  }
}

/** Visit every child node of a container tree. Nested containers are visited, then their children. */
export function walkContainerNodes(
  container: Container,
  visit: (node: ContainerNode, scopes: readonly string[], owner: Container) => void,
): void {
  const scopes = containerScopes(container);
  for (const node of container.nodes) {
    visit(node, scopes, container);
    if (node.type === "scope") walkContainerNodes(node, visit);
  }
}

export function walkWorkflowContainers(
  workflow: Workflow,
  visit: (entry: ContainerVisit) => void,
): void {
  walkContainers(workflow.root, visit);
}

export function walkWorkflowNodes(
  workflow: Workflow,
  visit: (node: ContainerNode, scopes: readonly string[], owner: Container) => void,
): void {
  walkContainerNodes(workflow.root, visit);
}

export function findStep(workflow: Workflow, path: string): Step | undefined {
  let found: Step | undefined;
  walkWorkflowNodes(workflow, (node) => {
    if (!found && node.type === "step" && node.identity.path === path) found = node;
  });
  return found;
}

export function findNestedContainer(workflow: Workflow, path: string): NestedContainer | undefined {
  let found: NestedContainer | undefined;
  walkWorkflowContainers(workflow, ({ container }) => {
    if (!found && container.type === "scope" && container.identity.path === path) found = container;
  });
  return found;
}

/** Inputs declared on one container, in document order. Nested containers keep their own inputs. */
export function collectContainerInputs(container: Container): InputNode[] {
  return container.nodes.filter((node): node is InputNode => node.type === "input");
}

/** The optional container return expression. Nested containers keep their own output. */
export function collectContainerOutput(container: Container): OutputNode | undefined {
  return container.output;
}

export function findContainer(workflow: Workflow, path: string): Container | undefined {
  let found: Container | undefined;
  walkWorkflowContainers(workflow, ({ container }) => {
    if (!found && container.identity.path === path) found = container;
  });
  return found;
}

export function collectWorkflowInputs(workflow: Workflow): InputNode[] {
  const inputs: InputNode[] = [];
  walkWorkflowNodes(workflow, (node) => {
    if (node.type === "input") inputs.push(node);
  });
  return inputs;
}
