import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";
import { createContext } from "../dist/runtime/context.js";
import { createNodeRegistry } from "../dist/runtime/node-registry.js";
import { createSequentialScheduler } from "../dist/runtime/sequential-scheduler.js";
import { createTaskRegistry } from "../dist/runtime/task-registry.js";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness() {
  const context = createContext();
  const nodes = createNodeRegistry();
  const tasks = createTaskRegistry("owner-1", nodes);
  const scheduler = createSequentialScheduler(context, nodes, tasks);
  return { context, nodes, tasks, scheduler };
}

function registerNode(nodes, { key, id, kind = "step", execute }) {
  const node = { key, kind, execute };
  if (id !== undefined) {
    node.id = id;
  }
  nodes.register(node);
}

test("completes an empty schedule", async () => {
  const { scheduler, tasks } = createHarness();
  await scheduler.run();
  assert.equal(tasks.list().length, 0);
});

test("executes nodes in registration order", async () => {
  const { nodes, scheduler } = createHarness();
  const order = [];

  registerNode(nodes, {
    key: "step-2",
    id: "second",
    execute: () => {
      order.push("second");
      return 2;
    },
  });
  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: () => {
      order.push("first");
      return 1;
    },
  });

  await scheduler.run();
  assert.deepEqual(order, ["second", "first"]);
});

test("waits for an async node before executing the next node", async () => {
  const { nodes, scheduler } = createHarness();
  const gate = createDeferred();
  const order = [];

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      order.push("first-start");
      await gate.promise;
      order.push("first-end");
      return 1;
    },
  });
  registerNode(nodes, {
    key: "step-2",
    id: "second",
    execute: () => {
      order.push("second");
      return 2;
    },
  });

  const running = scheduler.run();
  await Promise.resolve();
  assert.deepEqual(order, ["first-start"]);

  gate.resolve();
  await running;
  assert.deepEqual(order, ["first-start", "first-end", "second"]);
});

test("creates a unique default task for each executed node", async () => {
  const { nodes, tasks, scheduler } = createHarness();

  registerNode(nodes, { key: "step-1", id: "first", execute: () => 1 });
  registerNode(nodes, { key: "step-2", id: "second", execute: () => 2 });

  await scheduler.run();

  const listed = tasks.list();
  assert.equal(listed.length, 2);
  assert.notEqual(listed[0].taskId, listed[1].taskId);
  assert.equal(listed[0].snapshot().nodeKey, "step-1");
  assert.equal(listed[1].snapshot().nodeKey, "step-2");
  assert.equal(listed[0].snapshot().mode, "default");
  assert.equal(listed[1].snapshot().mode, "default");
});

test("does not create tasks for all nodes before execution starts", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const gate = createDeferred();

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      await gate.promise;
      return 1;
    },
  });
  registerNode(nodes, { key: "step-2", id: "second", execute: () => 2 });

  const running = scheduler.run();
  await Promise.resolve();
  assert.equal(tasks.list().length, 1);
  assert.equal(tasks.list()[0].snapshot().nodeKey, "step-1");

  gate.resolve();
  await running;
  assert.equal(tasks.list().length, 2);
});

test("transitions each task from pending through running to completed", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const gate = createDeferred();
  let seenRunning = false;

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      const snapshot = tasks.list()[0].snapshot();
      seenRunning = snapshot.status === "running";
      await gate.promise;
      return 1;
    },
  });

  const running = scheduler.run();
  await Promise.resolve();
  assert.equal(seenRunning, true);
  assert.equal(tasks.list()[0].snapshot().status, "running");

  gate.resolve();
  await running;
  assert.equal(tasks.list()[0].snapshot().status, "completed");
  assert.equal(tasks.list()[0].snapshot().result, 1);
});

test("executes step and scope callables through the same entry", async () => {
  const { nodes, scheduler } = createHarness();
  const calls = [];

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    kind: "step",
    execute: (supplied) => {
      calls.push({ kind: "step", supplied });
      return "step-result";
    },
  });
  registerNode(nodes, {
    key: "scope-1",
    id: "process",
    kind: "scope",
    execute: (supplied) => {
      calls.push({ kind: "scope", supplied });
      return "scope-result";
    },
  });

  await scheduler.run();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].kind, "step");
  assert.equal(calls[1].kind, "scope");
});

test("passes an empty supplied arguments object", async () => {
  const { nodes, scheduler } = createHarness();
  let received;

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: (supplied) => {
      received = supplied;
      return 1;
    },
  });

  await scheduler.run();
  assert.equal(typeof received, "object");
  assert.notEqual(received, null);
  assert.deepEqual(Object.keys(received), []);
});

test("publishes a named node result to context", async () => {
  const { context, nodes, scheduler } = createHarness();

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => ({ value: 4 }),
  });

  await scheduler.run();
  assert.deepEqual(context.snapshot().nodes.prepare, { value: 4 });
});

test("lets the next node read the previous named result", async () => {
  const { context, nodes, scheduler } = createHarness();
  let seen;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => 10,
  });
  registerNode(nodes, {
    key: "step-2",
    id: "calculate",
    execute: () => {
      seen = context.snapshot().nodes.prepare;
      return seen + 5;
    },
  });

  await scheduler.run();
  assert.equal(seen, 10);
  assert.equal(context.snapshot().nodes.calculate, 15);
});

test("does not publish an anonymous node result to context", async () => {
  const { context, nodes, scheduler } = createHarness();

  registerNode(nodes, {
    key: "anon-1",
    execute: () => ({ hidden: true }),
  });

  await scheduler.run();
  const snapshot = context.snapshot();
  assert.equal(Object.hasOwn(snapshot.nodes, "anon-1"), false);
  assert.deepEqual(Object.keys(snapshot.nodes), []);
});

test("stores an anonymous node result on its task", async () => {
  const { nodes, tasks, scheduler } = createHarness();

  registerNode(nodes, {
    key: "anon-1",
    execute: () => ({ hidden: true }),
  });

  await scheduler.run();
  const snapshot = tasks.list()[0].snapshot();
  assert.equal(snapshot.status, "completed");
  assert.deepEqual(snapshot.result, { hidden: true });
});

test("supports an undefined node result", async () => {
  const { context, nodes, tasks, scheduler } = createHarness();

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => undefined,
  });

  await scheduler.run();
  const snapshot = context.snapshot();
  assert.equal(Object.hasOwn(snapshot.nodes, "prepare"), true);
  assert.equal(snapshot.nodes.prepare, undefined);
  assert.equal(tasks.list()[0].snapshot().status, "completed");
  assert.equal(tasks.list()[0].snapshot().result, undefined);
});

test("isolates published and stored node results", async () => {
  const { context, nodes, tasks, scheduler } = createHarness();
  const original = { value: 1 };

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => original,
  });

  await scheduler.run();
  original.value = 9;

  const published = context.snapshot().nodes.prepare;
  const stored = tasks.list()[0].snapshot().result;
  published.value = 8;
  stored.value = 7;

  assert.deepEqual(context.snapshot().nodes.prepare, { value: 1 });
  assert.deepEqual(tasks.list()[0].snapshot().result, { value: 1 });
});

test("propagates a synchronous node error unchanged", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const error = new Error("sync-failure");

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: () => {
      throw error;
    },
  });

  await assert.rejects(() => scheduler.run(), (reason) => reason === error);
  const snapshot = tasks.list()[0].snapshot();
  assert.equal(snapshot.status, "failed");
  assert.equal(snapshot.error, error);
});

test("propagates an asynchronous node error unchanged", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const error = new Error("async-failure");

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: () => Promise.reject(error),
  });

  await assert.rejects(() => scheduler.run(), (reason) => reason === error);
  const snapshot = tasks.list()[0].snapshot();
  assert.equal(snapshot.status, "failed");
  assert.equal(snapshot.error, error);
});

test("fails the task when a result cannot be isolated", async () => {
  const { context, nodes, tasks, scheduler } = createHarness();

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: () => () => {},
  });

  await assert.rejects(() => scheduler.run());
  const snapshot = tasks.list()[0].snapshot();
  assert.equal(snapshot.status, "failed");
  assert.equal(Object.hasOwn(context.snapshot().nodes, "first"), false);
});

test("fails the task when context publication fails", async () => {
  const publicationError = new Error("publication-failed");
  const context = {
    setInput() {},
    setNodeResult() {
      throw publicationError;
    },
    snapshot() {
      return { input: Object.create(null), nodes: Object.create(null) };
    },
  };
  const nodes = createNodeRegistry();
  const tasks = createTaskRegistry("owner-1", nodes);
  const scheduler = createSequentialScheduler(context, nodes, tasks);

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: () => 1,
  });

  await assert.rejects(
    () => scheduler.run(),
    (reason) => reason === publicationError,
  );
  const snapshot = tasks.list()[0].snapshot();
  assert.equal(snapshot.status, "failed");
  assert.equal(snapshot.error, publicationError);
});

test("stops later nodes after a failure", async () => {
  const { nodes, scheduler } = createHarness();
  let secondCalled = false;

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: () => {
      throw new Error("stop");
    },
  });
  registerNode(nodes, {
    key: "step-2",
    id: "second",
    execute: () => {
      secondCalled = true;
      return 2;
    },
  });

  await assert.rejects(() => scheduler.run());
  assert.equal(secondCalled, false);
});

test("does not create a task for a node that never ran", async () => {
  const { nodes, tasks, scheduler } = createHarness();

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: () => {
      throw new Error("stop");
    },
  });
  registerNode(nodes, {
    key: "step-2",
    id: "second",
    execute: () => 2,
  });

  await assert.rejects(() => scheduler.run());
  assert.equal(tasks.list().length, 1);
  assert.equal(tasks.list()[0].snapshot().nodeKey, "step-1");
});

test("rejects repeated and concurrent run calls", async () => {
  const { nodes, scheduler } = createHarness();
  const gate = createDeferred();
  let executions = 0;

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      executions += 1;
      await gate.promise;
      return 1;
    },
  });

  const first = scheduler.run();
  await Promise.resolve();
  await assert.rejects(() => scheduler.run());
  gate.resolve();
  await first;
  await assert.rejects(() => scheduler.run());
  assert.equal(executions, 1);
});

test("does not add nodes registered during execution to the current schedule", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  let lateCalled = false;

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: () => {
      registerNode(nodes, {
        key: "step-2",
        id: "late",
        execute: () => {
          lateCalled = true;
          return 2;
        },
      });
      return 1;
    },
  });

  await scheduler.run();
  assert.equal(lateCalled, false);
  assert.equal(tasks.list().length, 1);
  assert.equal(nodes.list().length, 2);
});

test("isolates schedulers across container instances", async () => {
  const first = createWorkflowInstance("a.xml");
  const second = createWorkflowInstance("b.xml");
  const child = createScopeInstance(first, "process");
  let secondCalled = false;
  let childCalled = false;

  first.registry.register({
    key: "step-1",
    id: "first",
    kind: "step",
    execute: () => 1,
  });
  second.registry.register({
    key: "step-1",
    id: "first",
    kind: "step",
    execute: () => {
      secondCalled = true;
      return 2;
    },
  });
  child.registry.register({
    key: "step-1",
    id: "first",
    kind: "step",
    execute: () => {
      childCalled = true;
      return 3;
    },
  });

  await first.scheduler.run();

  assert.notEqual(first.scheduler, second.scheduler);
  assert.notEqual(first.scheduler, child.scheduler);
  assert.equal(first.context.snapshot().nodes.first, 1);
  assert.equal(secondCalled, false);
  assert.equal(childCalled, false);
  assert.equal(second.tasks.list().length, 0);
  assert.equal(child.tasks.list().length, 0);
  assert.deepEqual(second.context.snapshot().nodes, Object.create(null));
  assert.deepEqual(child.context.snapshot().nodes, Object.create(null));
});
