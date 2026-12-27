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
import { prepareInputs } from "../dist/runtime/input-output.js";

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

test("invoke returns a task id immediately", () => {
  const { nodes, scheduler } = createHarness();
  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  const taskId = scheduler.invoke("prepare", {});
  assert.equal(typeof taskId, "string");
  assert.notEqual(taskId, "");
});

test("invoke does not wait for node completion", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const gate = createDeferred();
  let finished = false;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      await gate.promise;
      finished = true;
      return 1;
    },
  });

  const taskId = scheduler.invoke("prepare", {});
  assert.equal(finished, false);
  assert.equal(tasks.get(taskId).snapshot().status, "pending");

  gate.resolve();
  await scheduler.wait(taskId);
  assert.equal(finished, true);
});

test("overlaps multiple explicit tasks asynchronously", async () => {
  const { nodes, scheduler } = createHarness();
  const firstGate = createDeferred();
  const secondGate = createDeferred();
  const order = [];

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      order.push("first-start");
      await firstGate.promise;
      order.push("first-end");
      return 1;
    },
  });
  registerNode(nodes, {
    key: "step-2",
    id: "second",
    execute: async () => {
      order.push("second-start");
      await secondGate.promise;
      order.push("second-end");
      return 2;
    },
  });

  const firstId = scheduler.invoke("first", {});
  const secondId = scheduler.invoke("second", {});
  await Promise.resolve();
  assert.deepEqual(order, ["first-start", "second-start"]);

  secondGate.resolve();
  firstGate.resolve();
  assert.equal(await scheduler.wait(firstId), 1);
  assert.equal(await scheduler.wait(secondId), 2);
  assert.deepEqual(order, [
    "first-start",
    "second-start",
    "second-end",
    "first-end",
  ]);
});

test("overlaps a default schedule node with an explicit task", async () => {
  const { nodes, scheduler } = createHarness();
  const defaultGate = createDeferred();
  const explicitGate = createDeferred();
  const order = [];

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: async (supplied) => {
      if (supplied.kind === "explicit") {
        order.push("explicit-start");
        await explicitGate.promise;
        order.push("explicit-end");
        return "explicit";
      }
      order.push("default-start");
      await defaultGate.promise;
      order.push("default-end");
      return "default";
    },
  });

  const running = scheduler.run();
  await Promise.resolve();
  const taskId = scheduler.invoke("prepare", { kind: "explicit" });
  await Promise.resolve();
  assert.deepEqual(order, ["default-start", "explicit-start"]);

  explicitGate.resolve();
  defaultGate.resolve();
  await running;
  assert.equal(await scheduler.wait(taskId), "explicit");
});

test("creates independent tasks for repeated invocations of the same node", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const seen = [];

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: (supplied) => {
      seen.push(supplied.value);
      return supplied.value;
    },
  });

  const firstId = scheduler.invoke("prepare", { value: 1 });
  const secondId = scheduler.invoke("prepare", { value: 2 });

  assert.notEqual(firstId, secondId);
  assert.equal(await scheduler.wait(firstId), 1);
  assert.equal(await scheduler.wait(secondId), 2);
  assert.deepEqual(seen, [1, 2]);
  assert.equal(tasks.get(firstId).snapshot().result, 1);
  assert.equal(tasks.get(secondId).snapshot().result, 2);
});

test("snapshots supplied arguments at invoke entry", async () => {
  const { nodes, scheduler } = createHarness();
  const supplied = { value: { n: 1 } };
  let received;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: (args) => {
      received = args;
      return args.value.n;
    },
  });

  const taskId = scheduler.invoke("prepare", supplied);
  supplied.value.n = 9;
  supplied.extra = true;

  assert.equal(await scheduler.wait(taskId), 1);
  assert.equal(received.value.n, 1);
  assert.equal(Object.hasOwn(received, "extra"), false);
});

test("rejects unisolatable supplied arguments without creating a task", () => {
  const { nodes, tasks, scheduler } = createHarness();
  let called = false;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      called = true;
      return 1;
    },
  });

  assert.throws(() => scheduler.invoke("prepare", { run: () => {} }));
  assert.equal(tasks.list().length, 0);
  assert.equal(called, false);
});

test("rejects invoke for an unknown id", () => {
  const { nodes, tasks, scheduler } = createHarness();
  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  assert.throws(() => scheduler.invoke("missing", {}));
  assert.equal(tasks.list().length, 0);
});

test("rejects invoke by an anonymous node internal key", () => {
  const { nodes, tasks, scheduler } = createHarness();
  registerNode(nodes, {
    key: "anon-1",
    execute: () => 1,
  });

  assert.throws(() => scheduler.invoke("anon-1", {}));
  assert.equal(tasks.list().length, 0);
});

test("creates explicit tasks with explicit mode", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  const taskId = scheduler.invoke("prepare", {});
  await scheduler.wait(taskId);
  const snapshot = tasks.get(taskId).snapshot();
  assert.equal(snapshot.mode, "explicit");
  assert.equal(snapshot.nodeKey, "step-1");
  assert.equal(snapshot.nodeId, "prepare");
});

test("does not publish an explicit result to context", async () => {
  const { context, nodes, scheduler } = createHarness();
  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => ({ value: 4 }),
  });

  const taskId = scheduler.invoke("prepare", {});
  assert.deepEqual(await scheduler.wait(taskId), { value: 4 });
  assert.equal(Object.hasOwn(context.snapshot().nodes, "prepare"), false);
});

test("keeps default and explicit results isolated from each other", async () => {
  const { context, nodes, tasks, scheduler } = createHarness();
  const defaultGate = createDeferred();

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: async (supplied) => {
      if (supplied.kind === "explicit") {
        return { source: "explicit" };
      }
      await defaultGate.promise;
      return { source: "default" };
    },
  });

  const running = scheduler.run();
  await Promise.resolve();
  const taskId = scheduler.invoke("prepare", { kind: "explicit" });
  const explicitResult = await scheduler.wait(taskId);
  defaultGate.resolve();
  await running;

  explicitResult.source = "mutated";
  const defaultTask = tasks.list().find((task) => task.snapshot().mode === "default");

  assert.deepEqual(context.snapshot().nodes.prepare, { source: "default" });
  assert.deepEqual(defaultTask.snapshot().result, { source: "default" });
  assert.deepEqual(tasks.get(taskId).snapshot().result, { source: "explicit" });
});

test("does not remove the default schedule when invoking a node", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  let defaultCalls = 0;
  let explicitCalls = 0;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: (supplied) => {
      if (supplied.kind === "explicit") {
        explicitCalls += 1;
        return "explicit";
      }
      defaultCalls += 1;
      return "default";
    },
  });

  const taskId = scheduler.invoke("prepare", { kind: "explicit" });
  await scheduler.wait(taskId);
  await scheduler.run();

  assert.equal(explicitCalls, 1);
  assert.equal(defaultCalls, 1);
  assert.equal(tasks.list().length, 2);
});

test("waits for pending and running tasks", async () => {
  const { nodes, scheduler } = createHarness();
  const gate = createDeferred();

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      await gate.promise;
      return 7;
    },
  });

  const taskId = scheduler.invoke("prepare", {});
  const pendingWait = scheduler.wait(taskId);
  await Promise.resolve();
  const runningWait = scheduler.wait(taskId);

  gate.resolve();
  assert.equal(await pendingWait, 7);
  assert.equal(await runningWait, 7);
});

test("waits for completed and failed tasks", async () => {
  const { nodes, scheduler } = createHarness();
  const error = new Error("explicit-failure");

  registerNode(nodes, {
    key: "step-1",
    id: "ok",
    execute: () => 3,
  });
  registerNode(nodes, {
    key: "step-2",
    id: "bad",
    execute: () => {
      throw error;
    },
  });

  const completedId = scheduler.invoke("ok", {});
  const failedId = scheduler.invoke("bad", {});
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(await scheduler.wait(completedId), 3);
  await assert.rejects(() => scheduler.wait(failedId), (reason) => reason === error);
});

test("isolates results across multiple waiters", async () => {
  const { nodes, scheduler } = createHarness();
  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => ({ n: 1 }),
  });

  const taskId = scheduler.invoke("prepare", {});
  const first = scheduler.wait(taskId);
  const second = scheduler.wait(taskId);
  const [firstResult, secondResult] = await Promise.all([first, second]);

  firstResult.n = 9;
  assert.equal(secondResult.n, 1);
  assert.equal((await scheduler.wait(taskId)).n, 1);
});

test("rejects wait for an unknown task id", async () => {
  const { scheduler } = createHarness();
  await assert.rejects(() => scheduler.wait("missing-task"));
});

test("rejects wait for another container task id", async () => {
  const first = createWorkflowInstance("a.xml");
  const second = createWorkflowInstance("b.xml");
  first.registry.register({
    key: "step-1",
    id: "prepare",
    kind: "step",
    execute: () => 1,
  });

  const taskId = first.scheduler.invoke("prepare", {});
  await first.scheduler.wait(taskId);
  await assert.rejects(() => second.scheduler.wait(taskId));
});

test("does not create an unhandled rejection when an explicit task fails without a waiter", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const error = new Error("unobserved-explicit");
  const seen = [];
  const onUnhandled = (reason) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    registerNode(nodes, {
      key: "step-1",
      id: "prepare",
      execute: () => {
        throw error;
      },
    });

    const taskId = scheduler.invoke("prepare", {});
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(seen, []);
    assert.equal(tasks.get(taskId).snapshot().status, "failed");
    assert.equal(tasks.get(taskId).snapshot().error, error);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("preserves the original explicit failure reason", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const error = new Error("original-explicit");

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => Promise.reject(error),
  });

  const taskId = scheduler.invoke("prepare", {});
  await assert.rejects(() => scheduler.wait(taskId), (reason) => reason === error);
  assert.equal(tasks.get(taskId).snapshot().error, error);
});

test("unschedules a node that has not started", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const gate = createDeferred();
  let secondCalled = false;

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      await gate.promise;
      return 1;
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

  const running = scheduler.run();
  await Promise.resolve();
  assert.equal(scheduler.unschedule("second"), true);
  gate.resolve();
  await running;

  assert.equal(secondCalled, false);
  assert.equal(tasks.list().length, 1);
  assert.equal(tasks.list()[0].snapshot().nodeKey, "step-1");
});

test("returns false when unscheduling a started or completed node", async () => {
  const { nodes, scheduler } = createHarness();
  const gate = createDeferred();

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      await gate.promise;
      return 1;
    },
  });

  const running = scheduler.run();
  await Promise.resolve();
  assert.equal(scheduler.unschedule("first"), false);
  gate.resolve();
  await running;
  assert.equal(scheduler.unschedule("first"), false);
});

test("returns false for a repeated unschedule", async () => {
  const { nodes, scheduler } = createHarness();
  const gate = createDeferred();

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      await gate.promise;
      return 1;
    },
  });
  registerNode(nodes, {
    key: "step-2",
    id: "second",
    execute: () => 2,
  });

  const running = scheduler.run();
  await Promise.resolve();
  assert.equal(scheduler.unschedule("second"), true);
  assert.equal(scheduler.unschedule("second"), false);
  gate.resolve();
  await running;
});

test("does not delete a node when unscheduling it", async () => {
  const { nodes, scheduler } = createHarness();
  const gate = createDeferred();

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      await gate.promise;
      return 1;
    },
  });
  registerNode(nodes, {
    key: "step-2",
    id: "second",
    execute: () => 2,
  });

  const running = scheduler.run();
  await Promise.resolve();
  scheduler.unschedule("second");
  assert.equal(nodes.getById("second").key, "step-2");
  gate.resolve();
  await running;
  assert.equal(nodes.list().length, 2);
});

test("still allows invoke after unschedule", async () => {
  const { nodes, scheduler } = createHarness();
  const gate = createDeferred();

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      await gate.promise;
      return 1;
    },
  });
  registerNode(nodes, {
    key: "step-2",
    id: "second",
    execute: () => 2,
  });

  const running = scheduler.run();
  await Promise.resolve();
  assert.equal(scheduler.unschedule("second"), true);
  const taskId = scheduler.invoke("second", {});
  assert.equal(await scheduler.wait(taskId), 2);
  gate.resolve();
  await running;
});

test("does not affect existing explicit tasks when unscheduling", async () => {
  const { nodes, scheduler } = createHarness();
  const defaultGate = createDeferred();
  const explicitGate = createDeferred();

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async (supplied) => {
      if (supplied.kind === "explicit") {
        await explicitGate.promise;
        return "explicit";
      }
      await defaultGate.promise;
      return "default";
    },
  });
  registerNode(nodes, {
    key: "step-2",
    id: "second",
    execute: () => 2,
  });

  const running = scheduler.run();
  await Promise.resolve();
  const taskId = scheduler.invoke("second", { kind: "explicit" });
  assert.equal(scheduler.unschedule("second"), true);
  explicitGate.resolve();
  assert.equal(await scheduler.wait(taskId), 2);
  defaultGate.resolve();
  await running;
});

test("lets an explicit task finish and be waited after the default schedule completes", async () => {
  const { nodes, scheduler } = createHarness();
  const gate = createDeferred();

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: async (supplied) => {
      if (supplied.kind === "explicit") {
        await gate.promise;
        return "explicit";
      }
      return "default";
    },
  });

  const taskId = scheduler.invoke("prepare", { kind: "explicit" });
  await scheduler.run();
  gate.resolve();
  assert.equal(await scheduler.wait(taskId), "explicit");
});

test("isolates invoke wait and unschedule across containers", async () => {
  const first = createWorkflowInstance("a.xml");
  const second = createWorkflowInstance("b.xml");
  let secondCalled = false;

  first.registry.register({
    key: "step-1",
    id: "prepare",
    kind: "step",
    execute: () => 1,
  });
  second.registry.register({
    key: "step-1",
    id: "prepare",
    kind: "step",
    execute: () => {
      secondCalled = true;
      return 2;
    },
  });

  const taskId = first.scheduler.invoke("prepare", {});
  assert.equal(await first.scheduler.wait(taskId), 1);
  assert.equal(secondCalled, false);
  assert.throws(() => second.scheduler.invoke("missing", {}));
  assert.equal(second.scheduler.unschedule("prepare"), false);
  assert.equal(second.tasks.list().length, 0);
});

test("keeps default schedule fail-fast behavior", async () => {
  const { nodes, tasks, scheduler } = createHarness();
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
  assert.equal(tasks.list().length, 1);
  assert.equal(scheduler.unschedule("second"), false);
});

test("returns false when unscheduling before the default schedule exists", () => {
  const { nodes, scheduler } = createHarness();
  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  assert.equal(scheduler.unschedule("prepare"), false);
});

test("rejects unschedule for an unknown id or anonymous key", () => {
  const { nodes, scheduler } = createHarness();
  registerNode(nodes, {
    key: "anon-1",
    execute: () => 1,
  });
  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  assert.throws(() => scheduler.unschedule("missing"));
  assert.throws(() => scheduler.unschedule("anon-1"));
});

test("preserves a non-enumerable own supplied property", async () => {
  const { nodes, scheduler } = createHarness();
  const supplied = {};
  Object.defineProperty(supplied, "hidden", {
    value: { n: 1 },
    enumerable: false,
  });
  let received;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: (args) => {
      received = args;
      return args.hidden.n;
    },
  });

  const taskId = scheduler.invoke("prepare", supplied);
  supplied.hidden.n = 9;

  assert.equal(await scheduler.wait(taskId), 1);
  assert.equal(Object.hasOwn(received, "hidden"), true);
  assert.equal(received.hidden.n, 1);
});

test("preserves a non-enumerable explicit undefined supplied property", async () => {
  const { nodes, scheduler } = createHarness();
  const supplied = {};
  Object.defineProperty(supplied, "hidden", {
    value: undefined,
    enumerable: false,
  });
  let received;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: (args) => {
      received = args;
      return Object.hasOwn(args, "hidden") && args.hidden === undefined;
    },
  });

  const taskId = scheduler.invoke("prepare", supplied);
  assert.equal(await scheduler.wait(taskId), true);
  assert.equal(Object.hasOwn(received, "hidden"), true);
  assert.equal(received.hidden, undefined);
});

test("rejects an uncloneable non-enumerable supplied property without creating a task", () => {
  const { nodes, tasks, scheduler } = createHarness();
  const supplied = {};
  let called = false;
  Object.defineProperty(supplied, "hidden", {
    value: () => {},
    enumerable: false,
  });

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      called = true;
      return 1;
    },
  });

  assert.throws(() => scheduler.invoke("prepare", supplied));
  assert.equal(tasks.list().length, 0);
  assert.equal(called, false);
});

test("does not pass inherited supplied properties to an invoked node", async () => {
  const { nodes, scheduler } = createHarness();
  const supplied = Object.create({ inherited: 99 });
  supplied.own = 1;
  let received;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: (args) => {
      received = args;
      return args.own;
    },
  });

  const taskId = scheduler.invoke("prepare", supplied);
  assert.equal(await scheduler.wait(taskId), 1);
  assert.equal(Object.hasOwn(received, "own"), true);
  assert.equal(Object.hasOwn(received, "inherited"), false);
  assert.equal(received.inherited, undefined);
});

test("preserves special supplied property names", async () => {
  const { nodes, scheduler } = createHarness();
  const supplied = {};
  Object.defineProperty(supplied, "__proto__", {
    value: "proto",
    enumerable: true,
    writable: true,
    configurable: true,
  });
  supplied.constructor = "ctor";
  supplied.toString = "str";
  let received;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: (args) => {
      received = args;
      return args.__proto__;
    },
  });

  const taskId = scheduler.invoke("prepare", supplied);
  assert.equal(await scheduler.wait(taskId), "proto");
  assert.equal(Object.hasOwn(received, "__proto__"), true);
  assert.equal(received.__proto__, "proto");
  assert.equal(received.constructor, "ctor");
  assert.equal(received.toString, "str");
});

test("lets prepareInputs reject unknown inputs after invoke snapshots them", async () => {
  const { context, nodes, tasks, scheduler } = createHarness();

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: (supplied) =>
      prepareInputs(context, [{ name: "number", evaluate: () => 1 }], supplied),
  });

  const taskId = scheduler.invoke("prepare", { number: 2, extra: 3 });
  await assert.rejects(() => scheduler.wait(taskId));
  assert.equal(tasks.get(taskId).snapshot().status, "failed");
});

test("rejects invoke after admission is closed", () => {
  const { nodes, tasks, scheduler } = createHarness();
  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  scheduler.closeAdmission();
  assert.throws(() => scheduler.invoke("prepare", {}));
  assert.equal(tasks.list().length, 0);
});

test("does not start an unstarted default schedule after admission is closed", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  let called = false;

  registerNode(nodes, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      called = true;
      return 1;
    },
  });

  scheduler.closeAdmission();
  await scheduler.run();
  assert.equal(called, false);
  assert.equal(tasks.list().length, 0);
});

test("clears pending default nodes when admission is closed", async () => {
  const { nodes, tasks, scheduler } = createHarness();
  const gate = createDeferred();
  let secondCalled = false;

  registerNode(nodes, {
    key: "step-1",
    id: "first",
    execute: async () => {
      await gate.promise;
      return 1;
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

  const running = scheduler.run();
  await Promise.resolve();
  scheduler.closeAdmission();
  gate.resolve();
  await running;

  assert.equal(secondCalled, false);
  assert.equal(tasks.list().length, 1);
});
