import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";
import { createNodeRegistry } from "../dist/runtime/node-registry.js";

function callable(label) {
  const execute = async () => label;
  execute.label = label;
  return execute;
}

test("registers a step node", () => {
  const registry = createNodeRegistry();
  const execute = callable("step");
  registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute,
  });

  const node = registry.getByKey("step-1");
  assert.equal(node.key, "step-1");
  assert.equal(node.id, "calculate");
  assert.equal(node.kind, "step");
  assert.equal(node.execute, execute);
});

test("registers a scope node", () => {
  const registry = createNodeRegistry();
  const execute = callable("scope");
  registry.register({
    key: "scope-1",
    id: "process",
    kind: "scope",
    execute,
  });

  const node = registry.getById("process");
  assert.equal(node.key, "scope-1");
  assert.equal(node.kind, "scope");
  assert.equal(node.execute, execute);
});

test("registers an anonymous node without an id", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "anon-1",
    kind: "step",
    execute: callable("anon"),
  });

  const node = registry.getByKey("anon-1");
  assert.equal(Object.hasOwn(node, "id"), false);
  assert.equal(registry.getById("anon-1"), undefined);
});

test("registers multiple anonymous nodes with distinct keys", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "anon-1",
    kind: "step",
    execute: callable("first"),
  });
  registry.register({
    key: "anon-2",
    kind: "scope",
    execute: callable("second"),
  });

  assert.equal(registry.list().length, 2);
  assert.equal(registry.getByKey("anon-1").kind, "step");
  assert.equal(registry.getByKey("anon-2").kind, "scope");
});

test("rejects a duplicate node key", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: callable("first"),
  });

  assert.throws(() =>
    registry.register({
      key: "step-1",
      id: "other",
      kind: "step",
      execute: callable("second"),
    }),
  );
});

test("rejects a duplicate node id", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: callable("first"),
  });

  assert.throws(() =>
    registry.register({
      key: "step-2",
      id: "calculate",
      kind: "scope",
      execute: callable("second"),
    }),
  );
});

test("keeps key and id lookup namespaces separate", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "internal-key",
    id: "public-id",
    kind: "step",
    execute: callable("named"),
  });
  registry.register({
    key: "public-id",
    kind: "step",
    execute: callable("anonymous"),
  });

  assert.equal(registry.getByKey("internal-key").id, "public-id");
  assert.equal(registry.getById("public-id").key, "internal-key");
  assert.equal(registry.getByKey("public-id").execute.label, "anonymous");
  assert.equal(registry.getById("internal-key"), undefined);
});

test("rejects empty or whitespace-only keys and ids", () => {
  const registry = createNodeRegistry();
  const execute = callable("invalid");

  assert.throws(() =>
    registry.register({ key: "", kind: "step", execute }),
  );
  assert.throws(() =>
    registry.register({ key: "   ", kind: "step", execute }),
  );
  assert.throws(() =>
    registry.register({ key: "step-1", id: "", kind: "step", execute }),
  );
  assert.throws(() =>
    registry.register({ key: "step-1", id: "  ", kind: "step", execute }),
  );
  assert.equal(registry.list().length, 0);
});

test("looks up nodes by key", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: callable("step"),
  });

  assert.equal(registry.getByKey("step-1").id, "calculate");
});

test("looks up nodes by declared id", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: callable("step"),
  });

  assert.equal(registry.getById("calculate").key, "step-1");
});

test("returns undefined when a node is missing", () => {
  const registry = createNodeRegistry();
  assert.equal(registry.getByKey("missing"), undefined);
  assert.equal(registry.getById("missing"), undefined);
});

test("supports special key and id names", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "__proto__",
    id: "constructor",
    kind: "step",
    execute: callable("special"),
  });

  assert.equal(registry.getByKey("__proto__").id, "constructor");
  assert.equal(registry.getById("constructor").key, "__proto__");
});

test("preserves registration order", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "second-looking",
    id: "b",
    kind: "step",
    execute: callable("b"),
  });
  registry.register({
    key: "first-looking",
    id: "a",
    kind: "scope",
    execute: callable("a"),
  });

  assert.deepEqual(
    registry.list().map((node) => node.key),
    ["second-looking", "first-looking"],
  );
});

test("does not change existing nodes when registration fails", () => {
  const registry = createNodeRegistry();
  const execute = callable("kept");
  registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute,
  });

  assert.throws(() =>
    registry.register({
      key: "step-1",
      id: "other",
      kind: "step",
      execute: callable("rejected"),
    }),
  );

  const nodes = registry.list();
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].key, "step-1");
  assert.equal(nodes[0].id, "calculate");
  assert.equal(nodes[0].execute, execute);
});

test("does not let original metadata mutation affect the registry", () => {
  const registry = createNodeRegistry();
  const node = {
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: callable("step"),
  };
  registry.register(node);

  node.key = "changed";
  node.id = "other";
  node.kind = "scope";

  const stored = registry.getByKey("step-1");
  assert.equal(stored.key, "step-1");
  assert.equal(stored.id, "calculate");
  assert.equal(stored.kind, "step");
  assert.equal(registry.getByKey("changed"), undefined);
});

test("does not let lookup results or lists mutate registry state", () => {
  const registry = createNodeRegistry();
  registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: callable("step"),
  });

  const lookedUp = registry.getByKey("step-1");
  lookedUp.key = "changed";
  lookedUp.id = "other";
  lookedUp.kind = "scope";

  const listed = registry.list();
  listed.push({
    key: "injected",
    kind: "step",
    execute: callable("injected"),
  });
  listed[0].id = "mutated";

  assert.equal(registry.getByKey("step-1").id, "calculate");
  assert.equal(registry.getById("calculate").key, "step-1");
  assert.equal(registry.list().length, 1);
  assert.equal(registry.getByKey("injected"), undefined);
});

test("preserves the original callable reference", () => {
  const registry = createNodeRegistry();
  const execute = callable("step");
  registry.register({
    key: "step-1",
    kind: "step",
    execute,
  });

  assert.equal(registry.getByKey("step-1").execute, execute);
  assert.equal(registry.list()[0].execute, execute);
});

test("does not execute a callable during registration or lookup", () => {
  const registry = createNodeRegistry();
  let called = false;
  const execute = () => {
    called = true;
    return 1;
  };

  registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute,
  });
  registry.getByKey("step-1");
  registry.getById("calculate");
  registry.list();

  assert.equal(called, false);
});

test("isolates registries across workflow instances", () => {
  const first = createWorkflowInstance("main.xml");
  const second = createWorkflowInstance("main.xml");
  first.registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: callable("first"),
  });

  assert.notEqual(first.registry, second.registry);
  assert.equal(second.registry.getById("calculate"), undefined);
  assert.equal(second.registry.list().length, 0);
});

test("isolates parent and child registries", () => {
  const root = createWorkflowInstance("main.xml");
  root.registry.register({
    key: "parent-step",
    id: "prepare",
    kind: "step",
    execute: callable("parent"),
  });

  const child = createScopeInstance(root, "process");
  child.registry.register({
    key: "child-step",
    id: "calculate",
    kind: "step",
    execute: callable("child"),
  });

  assert.notEqual(root.registry, child.registry);
  assert.equal(child.registry.getById("prepare"), undefined);
  assert.equal(root.registry.getById("calculate"), undefined);
  assert.equal(child.registry.list().length, 1);
  assert.equal(root.registry.list().length, 1);
});

test("isolates registries of repeated scope instances", () => {
  const root = createWorkflowInstance("main.xml");
  const first = createScopeInstance(root, "request");
  const second = createScopeInstance(root, "request");

  first.registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: callable("first"),
  });

  assert.notEqual(first.registry, second.registry);
  assert.equal(second.registry.getById("calculate"), undefined);
  assert.equal(first.registry.getById("calculate").key, "step-1");
});
