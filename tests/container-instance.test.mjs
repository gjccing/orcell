import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";

test("creates a workflow instance", () => {
  const instance = createWorkflowInstance("main.xml");
  assert.equal(instance.kind, "workflow");
  assert.equal(typeof instance.instanceId, "string");
  assert.notEqual(instance.instanceId, "");
});

test("preserves workflow sourcePath exactly", () => {
  const instance = createWorkflowInstance("./flows/../main.xml");
  assert.equal(instance.sourcePath, "./flows/../main.xml");
});

test("workflow instances have no parent or nodeId", () => {
  const instance = createWorkflowInstance("main.xml");
  assert.equal("parent" in instance, false);
  assert.equal("nodeId" in instance, false);
});

test("creates distinct workflow instance ids for the same source", () => {
  const first = createWorkflowInstance("main.xml");
  const second = createWorkflowInstance("main.xml");
  assert.notEqual(first.instanceId, second.instanceId);
  assert.equal(first.sourcePath, second.sourcePath);
});

test("creates a scope instance", () => {
  const root = createWorkflowInstance("main.xml");
  const scope = createScopeInstance(root, "request");
  assert.equal(scope.kind, "scope");
  assert.equal(typeof scope.instanceId, "string");
  assert.notEqual(scope.instanceId, "");
});

test("preserves a declared scope nodeId", () => {
  const root = createWorkflowInstance("main.xml");
  const scope = createScopeInstance(root, "request");
  assert.equal(scope.nodeId, "request");
});

test("keeps the actual parent instance reference", () => {
  const root = createWorkflowInstance("main.xml");
  const scope = createScopeInstance(root, "request");
  assert.equal(scope.parent, root);
});

test("creates distinct scope instance ids for repeated invocations", () => {
  const root = createWorkflowInstance("main.xml");
  const first = createScopeInstance(root, "request");
  const second = createScopeInstance(root, "request");
  assert.notEqual(first.instanceId, second.instanceId);
  assert.equal(first.parent, root);
  assert.equal(second.parent, root);
  assert.equal(first.nodeId, second.nodeId);
});

test("keeps scope instances from different workflows independent", () => {
  const firstRoot = createWorkflowInstance("a.xml");
  const secondRoot = createWorkflowInstance("b.xml");
  const firstScope = createScopeInstance(firstRoot, "request");
  const secondScope = createScopeInstance(secondRoot, "request");

  assert.notEqual(firstScope.instanceId, secondScope.instanceId);
  assert.equal(firstScope.parent, firstRoot);
  assert.equal(secondScope.parent, secondRoot);
  assert.notEqual(firstScope.parent, secondScope.parent);
});

test("supports nested scope hierarchy", () => {
  const root = createWorkflowInstance("main.xml");
  const outer = createScopeInstance(root, "outer");
  const inner = createScopeInstance(outer, "inner");

  assert.equal(outer.parent, root);
  assert.equal(inner.parent, outer);
  assert.equal(inner.parent.parent, root);
});

test("keeps anonymous scopes without a nodeId", () => {
  const root = createWorkflowInstance("main.xml");
  const scope = createScopeInstance(root);
  assert.equal("nodeId" in scope, false);
  assert.equal(scope.parent, root);
});

test("does not modify the parent when creating a child instance", () => {
  const root = createWorkflowInstance("main.xml");
  const before = {
    kind: root.kind,
    instanceId: root.instanceId,
    sourcePath: root.sourcePath,
    context: root.context,
    registry: root.registry,
    tasks: root.tasks,
    scheduler: root.scheduler,
    resources: root.resources,
    lifecycle: root.lifecycle,
    snapshot: root.context.snapshot(),
  };
  createScopeInstance(root, "request");
  assert.equal(root.kind, before.kind);
  assert.equal(root.instanceId, before.instanceId);
  assert.equal(root.sourcePath, before.sourcePath);
  assert.equal(root.context, before.context);
  assert.equal(root.registry, before.registry);
  assert.equal(root.tasks, before.tasks);
  assert.equal(root.scheduler, before.scheduler);
  assert.equal(root.resources, before.resources);
  assert.equal(root.lifecycle, before.lifecycle);
  assert.deepEqual(root.context.snapshot(), before.snapshot);
});

test("gives each container instance its own node registry", () => {
  const root = createWorkflowInstance("main.xml");
  const child = createScopeInstance(root, "process");
  const sibling = createScopeInstance(root, "process");

  assert.equal(typeof root.registry.register, "function");
  assert.equal(typeof child.registry.register, "function");
  assert.notEqual(root.registry, child.registry);
  assert.notEqual(child.registry, sibling.registry);
  assert.deepEqual(root.registry.list(), []);
  assert.deepEqual(child.registry.list(), []);
});

test("gives each container instance its own task registry", () => {
  const root = createWorkflowInstance("main.xml");
  const child = createScopeInstance(root, "process");
  const sibling = createScopeInstance(root, "process");

  assert.equal(typeof root.tasks.create, "function");
  assert.equal(typeof child.tasks.create, "function");
  assert.notEqual(root.tasks, child.tasks);
  assert.notEqual(child.tasks, sibling.tasks);
  assert.deepEqual(root.tasks.list(), []);
  assert.deepEqual(child.tasks.list(), []);
});

test("gives each container instance its own scheduler", () => {
  const root = createWorkflowInstance("main.xml");
  const child = createScopeInstance(root, "process");
  const sibling = createScopeInstance(root, "process");

  assert.equal(typeof root.scheduler.run, "function");
  assert.equal(typeof child.scheduler.run, "function");
  assert.notEqual(root.scheduler, child.scheduler);
  assert.notEqual(child.scheduler, sibling.scheduler);
});

test("gives each container instance its own resource registry", () => {
  const root = createWorkflowInstance("main.xml");
  const child = createScopeInstance(root, "process");
  const sibling = createScopeInstance(root, "process");

  assert.equal(typeof root.resources.retain, "function");
  assert.equal(typeof child.resources.retain, "function");
  assert.notEqual(root.resources, child.resources);
  assert.notEqual(child.resources, sibling.resources);
  assert.equal(root.resources.hasActiveResources(), false);
  assert.equal(child.resources.hasActiveResources(), false);
});

test("gives each container instance its own lifecycle", () => {
  const root = createWorkflowInstance("main.xml");
  const child = createScopeInstance(root, "process");
  const sibling = createScopeInstance(root, "process");

  assert.equal(typeof root.lifecycle.run, "function");
  assert.equal(typeof child.lifecycle.run, "function");
  assert.equal(root.lifecycle.getStatus(), "created");
  assert.notEqual(root.lifecycle, child.lifecycle);
  assert.notEqual(child.lifecycle, sibling.lifecycle);
});

test("creates instances without a core model node", () => {
  const root = createWorkflowInstance("standalone.xml");
  const scope = createScopeInstance(root, "worker");
  assert.equal(root.sourcePath, "standalone.xml");
  assert.equal(scope.nodeId, "worker");
  assert.equal(scope.parent, root);
});
