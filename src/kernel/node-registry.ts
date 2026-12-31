import type { InputValues } from "./input-output.js";

export type NodeCallable = (
  supplied: InputValues,
  signal: AbortSignal,
) => unknown | Promise<unknown>;

export type RegisteredNode = {
  readonly key: string;
  readonly id?: string;
  readonly kind: "step" | "scope";
  readonly inputLabels?: ReadonlyMap<string, string>;
  readonly execute: NodeCallable;
};

export type NodeRegistry = {
  register(node: RegisteredNode): void;
  getByKey(key: string): RegisteredNode | undefined;
  getById(id: string): RegisteredNode | undefined;
  list(): readonly RegisteredNode[];
};

export function createNodeRegistry(): NodeRegistry {
  const nodes: RegisteredNode[] = [];
  const nodesByKey = new Map<string, RegisteredNode>();
  const nodesById = new Map<string, RegisteredNode>();

  return {
    register(node) {
      const stored = copyRegisteredNode(node);
      assertRegistrable(stored, nodesByKey, nodesById);

      nodes.push(stored);
      nodesByKey.set(stored.key, stored);
      if (stored.id !== undefined) {
        nodesById.set(stored.id, stored);
      }
    },
    getByKey(key) {
      const node = nodesByKey.get(key);
      return node === undefined ? undefined : copyRegisteredNode(node);
    },
    getById(id) {
      const node = nodesById.get(id);
      return node === undefined ? undefined : copyRegisteredNode(node);
    },
    list() {
      return nodes.map((node) => copyRegisteredNode(node));
    },
  };
}

function copyRegisteredNode(node: RegisteredNode): RegisteredNode {
  return {
    key: node.key,
    ...(node.id !== undefined && { id: node.id }),
    kind: node.kind,
    ...(node.inputLabels && { inputLabels: node.inputLabels }),
    execute: node.execute,
  };
}

function assertRegistrable(
  node: RegisteredNode,
  nodesByKey: Map<string, RegisteredNode>,
  nodesById: Map<string, RegisteredNode>,
): void {
  assertIdentity("key", node.key);

  if (node.id !== undefined) {
    assertIdentity("id", node.id);
  }

  if (node.kind !== "step" && node.kind !== "scope") {
    throw new Error("Registered node kind must be step or scope");
  }

  if (typeof node.execute !== "function") {
    throw new Error("Registered node execute must be a function");
  }

  if (nodesByKey.has(node.key)) {
    throw new Error(`Duplicate node key: ${node.key}`);
  }

  if (node.id !== undefined && nodesById.has(node.id)) {
    throw new Error(`Duplicate node id: ${node.id}`);
  }
}

function assertIdentity(label: "key" | "id", value: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Node ${label} must not be empty or whitespace-only`);
  }
}
