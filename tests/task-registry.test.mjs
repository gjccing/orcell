import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";
import { createNodeRegistry } from "../dist/runtime/node-registry.js";
import { createTaskRegistry } from "../dist/runtime/task-registry.js";

function registerStep(registry, key, id) {
  let called = false;
  const node = {
    key,
    kind: "step",
    execute: () => {
      called = true;
      return 1;
    },
  };
  if (id !== undefined) {
    node.id = id;
  }
  registry.register(node);
  return {
    wasCalled() {
      return called;
    },
  };
}

test("creates multiple tasks for the same node", () => {
  const nodes = createNodeRegistry();
  registerStep(nodes, "step-1", "calculate");
  const tasks = createTaskRegistry("owner-1", nodes);

  const first = tasks.create("step-1", "default");
  const second = tasks.create("step-1", "explicit");

  assert.notEqual(first.taskId, second.taskId);
  assert.equal(first.snapshot().nodeKey, "step-1");
  assert.equal(second.snapshot().nodeKey, "step-1");
  assert.equal(tasks.list().length, 2);
});

test("looks up tasks by task id", () => {
  const nodes = createNodeRegistry();
  registerStep(nodes, "step-1", "calculate");
  const tasks = createTaskRegistry("owner-1", nodes);
  const task = tasks.create("step-1", "default");

  assert.equal(tasks.get(task.taskId), task);
  assert.equal(tasks.get("missing"), undefined);
});

test("rejects task creation for an unregistered node", () => {
  const tasks = createTaskRegistry("owner-1", createNodeRegistry());
  assert.throws(() => tasks.create("missing", "default"));
  assert.equal(tasks.list().length, 0);
});

test("creates a task for an anonymous node", () => {
  const nodes = createNodeRegistry();
  registerStep(nodes, "anon-1");
  const tasks = createTaskRegistry("owner-1", nodes);
  const task = tasks.create("anon-1", "default");
  const snapshot = task.snapshot();

  assert.equal(snapshot.nodeKey, "anon-1");
  assert.equal(Object.hasOwn(snapshot, "nodeId"), false);
});

test("preserves task creation order", () => {
  const nodes = createNodeRegistry();
  registerStep(nodes, "step-1", "first");
  registerStep(nodes, "step-2", "second");
  const tasks = createTaskRegistry("owner-1", nodes);

  const first = tasks.create("step-2", "default");
  const second = tasks.create("step-1", "explicit");

  assert.deepEqual(
    tasks.list().map((task) => task.taskId),
    [first.taskId, second.taskId],
  );
});

test("does not let list mutation affect the task registry", () => {
  const nodes = createNodeRegistry();
  registerStep(nodes, "step-1", "calculate");
  const tasks = createTaskRegistry("owner-1", nodes);
  const task = tasks.create("step-1", "default");

  const listed = tasks.list();
  listed.push(task);
  listed.pop();

  assert.equal(tasks.list().length, 1);
  assert.equal(tasks.get(task.taskId), task);
});

test("does not execute a callable when creating a task", () => {
  const nodes = createNodeRegistry();
  const tracker = registerStep(nodes, "step-1", "calculate");
  const tasks = createTaskRegistry("owner-1", nodes);

  tasks.create("step-1", "default");
  assert.equal(tracker.wasCalled(), false);
});

test("keeps terminal tasks in the registry", () => {
  const nodes = createNodeRegistry();
  registerStep(nodes, "step-1", "calculate");
  const tasks = createTaskRegistry("owner-1", nodes);
  const task = tasks.create("step-1", "default");
  task.start();
  task.complete(1);

  assert.equal(tasks.get(task.taskId), task);
  assert.equal(tasks.list().length, 1);
  assert.equal(nodes.getByKey("step-1").id, "calculate");
});

test("isolates parent and child task registries", () => {
  const root = createWorkflowInstance("main.xml");
  root.registry.register({
    key: "parent-step",
    id: "prepare",
    kind: "step",
    execute: () => 1,
  });
  const parentTask = root.tasks.create("parent-step", "default");

  const child = createScopeInstance(root, "process");
  child.registry.register({
    key: "child-step",
    id: "calculate",
    kind: "step",
    execute: () => 2,
  });
  const childTask = child.tasks.create("child-step", "default");

  assert.notEqual(root.tasks, child.tasks);
  assert.equal(root.tasks.get(childTask.taskId), undefined);
  assert.equal(child.tasks.get(parentTask.taskId), undefined);
  assert.equal(root.tasks.list().length, 1);
  assert.equal(child.tasks.list().length, 1);
});

test("isolates task registries across container instances", () => {
  const first = createWorkflowInstance("main.xml");
  const second = createWorkflowInstance("main.xml");
  first.registry.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: () => 1,
  });
  const task = first.tasks.create("step-1", "default");

  assert.notEqual(first.tasks, second.tasks);
  assert.equal(second.tasks.get(task.taskId), undefined);
  assert.equal(second.tasks.list().length, 0);
});

test("tracks active tasks and the first failure before notifying observers", () => {
  const nodes = createNodeRegistry();
  registerStep(nodes, "a");
  const tasks = createTaskRegistry("owner", nodes);
  const observations = [];
  tasks.subscribe(() => observations.push([
    tasks.hasActiveTasks(), tasks.listActive().length, tasks.getFailure(),
  ]));
  const first = tasks.create("a", "explicit");
  const second = tasks.create("a", "explicit");
  const third = tasks.create("a", "explicit");
  tasks.listActive().pop();
  second.start();
  second.fail(undefined);
  first.requestCancellation();
  third.start();
  third.fail(new Error("later"));
  const failure = { reason: undefined };
  assert.deepEqual(observations, [
    [true, 1, undefined], [true, 2, undefined], [true, 3, undefined],
    [true, 2, failure], [true, 1, failure], [false, 0, failure],
  ]);
  assert.deepEqual(tasks.list(), [first, second, third]);
});

test("normal lifecycle settlement never enumerates task history", async () => {
  const owner = createWorkflowInstance("main.xml");
  registerStep(owner.registry, "a", "a");
  let scans = 0;
  const list = owner.tasks.list;
  owner.tasks.list = () => {
    scans++;
    return list();
  };
  await owner.lifecycle.run({
    initialize() {
      for (let i = 0; i < 50; i++) owner.scheduler.invoke("a", {});
    },
  });
  assert.equal(scans, 0);
  assert.equal(list().length, 51);
  assert.equal(owner.tasks.hasActiveTasks(), false);
  assert.deepEqual(owner.tasks.listActive(), []);
  assert.equal(await owner.scheduler.wait(list()[0].taskId), 1);
});

test("cancelling a batch visits the active tasks once despite terminal notifications", async () => {
  const owner = createWorkflowInstance("main.xml");
  registerStep(owner.registry, "a", "a");
  const controller = new AbortController();
  let scans = 0;
  const listActive = owner.tasks.listActive;
  owner.tasks.listActive = () => {
    scans++;
    return listActive();
  };
  await assert.rejects(owner.lifecycle.run({
    signal: controller.signal,
    initialize() {
      for (let i = 0; i < 100; i++) owner.scheduler.invoke("a", {});
      controller.abort();
    },
  }), { name: "CancellationError" });
  assert.equal(scans, 1);
  assert.equal(owner.tasks.list().length, 100);
  assert.ok(owner.tasks.list().every(task => task.getStatus() === "cancelled"));
});

test("a long-lived registry releases settled execution objects across 20,000 invocations", () => {
  const script = fileURLToPath(new URL("./task-memory.mjs", import.meta.url));
  const result = spawnSync(process.execPath, ["--expose-gc", script], { encoding: "utf8", timeout: 60000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Retained heap bytes \d+/);
});
