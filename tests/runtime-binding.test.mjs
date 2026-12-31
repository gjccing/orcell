import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";
import { createContext } from "../dist/runtime/context.js";
import { createNodeRegistry } from "../dist/runtime/node-registry.js";
import {
  bindRuntimeCallback,
  getRuntimeContext,
  requireRuntimeContext,
  runWithRuntimeContext,
} from "../dist/runtime/runtime-binding.js";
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

function registerNode(instance, { key, id, kind = "step", execute }) {
  const node = { key, kind, execute };
  if (id !== undefined) {
    node.id = id;
  }
  instance.registry.register(node);
}

function createBinding(instance, taskId, signal) {
  return {
    instanceId: instance.instanceId,
    scheduler: instance.scheduler,
    resources: instance.resources,
    lifecycle: instance.lifecycle,
    taskId,
    signal,
  };
}

test("has no runtime context outside a binding", () => {
  assert.equal(getRuntimeContext(), undefined);
});

test("requireRuntimeContext throws when no binding is active", () => {
  assert.throws(() => requireRuntimeContext());
});

test("sync and async execution receive the active binding", async () => {
  const instance = createWorkflowInstance("main.xml");
  const signal = new AbortController().signal;
  const binding = createBinding(instance, "task-1", signal);

  const syncValue = runWithRuntimeContext(binding, () => requireRuntimeContext());
  assert.equal(syncValue.taskId, "task-1");
  assert.equal(syncValue.instanceId, instance.instanceId);

  const asyncValue = await runWithRuntimeContext(binding, async () => {
    return requireRuntimeContext();
  });
  assert.equal(asyncValue.taskId, "task-1");
  assert.equal(getRuntimeContext(), undefined);
});

test("keeps binding across multiple awaits", async () => {
  const instance = createWorkflowInstance("main.xml");
  const binding = createBinding(instance, "task-await", new AbortController().signal);
  const first = createDeferred();
  const second = createDeferred();

  const running = runWithRuntimeContext(binding, async () => {
    await first.promise;
    assert.equal(requireRuntimeContext().taskId, "task-await");
    await second.promise;
    return requireRuntimeContext().taskId;
  });

  first.resolve();
  second.resolve();
  assert.equal(await running, "task-await");
});

test("isolates bindings across parallel tasks", async () => {
  const instance = createWorkflowInstance("main.xml");
  const firstStarted = createDeferred();
  const secondStarted = createDeferred();
  const firstGate = createDeferred();
  const secondGate = createDeferred();
  const seen = [];

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("first"), true);
      assert.equal(instance.scheduler.unschedule("second"), true);
      instance.scheduler.invoke("first", {});
      instance.scheduler.invoke("second", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "first",
    execute: async () => {
      const binding = requireRuntimeContext();
      firstStarted.resolve(binding.taskId);
      await firstGate.promise;
      seen.push(["first", requireRuntimeContext().taskId]);
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "second",
    execute: async () => {
      const binding = requireRuntimeContext();
      secondStarted.resolve(binding.taskId);
      await secondGate.promise;
      seen.push(["second", requireRuntimeContext().taskId]);
      return 2;
    },
  });

  const running = instance.lifecycle.run();
  const firstTaskId = await firstStarted.promise;
  const secondTaskId = await secondStarted.promise;
  assert.notEqual(firstTaskId, secondTaskId);
  firstGate.resolve();
  secondGate.resolve();
  await running;
  assert.deepEqual(
    seen.sort((left, right) => left[0].localeCompare(right[0])),
    [
      ["first", firstTaskId],
      ["second", secondTaskId],
    ],
  );
});

test("restores the outer binding after a nested binding ends", () => {
  const instance = createWorkflowInstance("main.xml");
  const outer = createBinding(instance, "outer", new AbortController().signal);
  const inner = createBinding(instance, "inner", new AbortController().signal);

  runWithRuntimeContext(outer, () => {
    assert.equal(requireRuntimeContext().taskId, "outer");
    runWithRuntimeContext(inner, () => {
      assert.equal(requireRuntimeContext().taskId, "inner");
    });
    assert.equal(requireRuntimeContext().taskId, "outer");
  });
  assert.equal(getRuntimeContext(), undefined);
});

test("sync throws and promise rejections restore the outer binding", async () => {
  const instance = createWorkflowInstance("main.xml");
  const outer = createBinding(instance, "outer", new AbortController().signal);
  const inner = createBinding(instance, "inner", new AbortController().signal);
  const syncError = new Error("sync-bind");
  const asyncError = new Error("async-bind");

  runWithRuntimeContext(outer, () => {
    assert.throws(
      () =>
        runWithRuntimeContext(inner, () => {
          throw syncError;
        }),
      (reason) => reason === syncError,
    );
    assert.equal(requireRuntimeContext().taskId, "outer");
  });

  await runWithRuntimeContext(outer, async () => {
    await assert.rejects(
      () =>
        runWithRuntimeContext(inner, async () => {
          throw asyncError;
        }),
      (reason) => reason === asyncError,
    );
    assert.equal(requireRuntimeContext().taskId, "outer");
  });
  assert.equal(getRuntimeContext(), undefined);
});

test("default tasks receive owner, task id, and signal", async () => {
  const instance = createWorkflowInstance("main.xml");
  let seen;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: (_input, signal) => {
      const binding = requireRuntimeContext();
      seen = {
        instanceId: binding.instanceId,
        taskId: binding.taskId,
        signal: binding.signal,
        scheduler: binding.scheduler,
        resources: binding.resources,
        lifecycle: binding.lifecycle,
        executeSignal: signal,
      };
      return 1;
    },
  });

  await instance.lifecycle.run();
  const task = instance.tasks.list()[0];
  assert.equal(seen.instanceId, instance.instanceId);
  assert.equal(seen.taskId, task.taskId);
  assert.equal(seen.signal, task.signal);
  assert.equal(seen.executeSignal, task.signal);
  assert.equal(seen.scheduler, instance.scheduler);
  assert.equal(seen.resources, instance.resources);
  assert.equal(seen.lifecycle, instance.lifecycle);
});

test("explicit tasks receive their own task id and signal", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  let seen;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("later"), true);
      instance.scheduler.invoke("later", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "later",
    execute: (_input, signal) => {
      const binding = requireRuntimeContext();
      seen = { taskId: binding.taskId, signal: binding.signal, executeSignal: signal };
      started.resolve();
      return 2;
    },
  });

  await instance.lifecycle.run();
  await started.promise;
  const task = instance.tasks.list().find((item) => item.snapshot().mode === "explicit");
  assert.equal(seen.taskId, task.taskId);
  assert.equal(seen.signal, task.signal);
  assert.equal(seen.executeSignal, task.signal);
});

test("parent child and sibling instances do not share bindings", async () => {
  const parent = createWorkflowInstance("main.xml");
  const child = createScopeInstance(parent, "process");
  const sibling = createScopeInstance(parent, "other");
  const seen = [];

  registerNode(parent, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      seen.push(requireRuntimeContext().instanceId);
      return 1;
    },
  });
  registerNode(child, {
    key: "step-1",
    id: "calculate",
    execute: () => {
      seen.push(requireRuntimeContext().instanceId);
      return 2;
    },
  });
  registerNode(sibling, {
    key: "step-1",
    id: "calculate",
    execute: () => {
      seen.push(requireRuntimeContext().instanceId);
      return 3;
    },
  });

  await parent.lifecycle.run();
  await child.lifecycle.run();
  await sibling.lifecycle.run();
  assert.deepEqual(seen, [
    parent.instanceId,
    child.instanceId,
    sibling.instanceId,
  ]);
});

test("bound callbacks keep the captured binding", async () => {
  const instance = createWorkflowInstance("main.xml");
  const other = createWorkflowInstance("other.xml");
  const captured = createBinding(instance, "captured", new AbortController().signal);
  const current = createBinding(other, "current", new AbortController().signal);
  let callback;

  runWithRuntimeContext(captured, () => {
    callback = bindRuntimeCallback(() => requireRuntimeContext().taskId);
  });

  const seen = runWithRuntimeContext(current, () => callback());
  assert.equal(seen, "captured");
});

test("bound callbacks preserve this, arguments, return values, and errors", async () => {
  const instance = createWorkflowInstance("main.xml");
  const binding = createBinding(instance, "callback", new AbortController().signal);
  const receiver = {
    prefix: "ok",
    read(value) {
      return `${this.prefix}:${value}:${requireRuntimeContext().taskId}`;
    },
    fail(error) {
      throw error;
    },
    async reject(error) {
      throw error;
    },
  };
  const error = new Error("callback-failed");
  let read;
  let fail;
  let reject;

  runWithRuntimeContext(binding, () => {
    read = bindRuntimeCallback(receiver.read);
    fail = bindRuntimeCallback(receiver.fail);
    reject = bindRuntimeCallback(receiver.reject);
  });

  assert.equal(read.call(receiver, 7), "ok:7:callback");
  assert.throws(() => fail.call(receiver, error), (reason) => reason === error);
  await assert.rejects(() => reject.call(receiver, error), (reason) => reason === error);
});

test("callbacks keep binding after the task ends while the owner is alive", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = createDeferred();
  let callback;
  let release;

  const originalRun = instance.scheduler.run.bind(instance.scheduler);
  instance.scheduler.run = async () => {
    await originalRun();
    defaultScheduleCompleted.resolve();
  };

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = instance.resources.retain(() => {});
      callback = bindRuntimeCallback(() => requireRuntimeContext());
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted.promise;
  const task = instance.tasks.list()[0];
  assert.equal(task.getStatus(), "completed");
  const binding = callback();
  assert.equal(binding.taskId, task.taskId);
  assert.equal(binding.instanceId, instance.instanceId);
  assert.equal(instance.lifecycle.getStatus(), "running");
  await release();
  await running;
});

test("callbacks observe the latest lifecycle status after the owner ends", async () => {
  const instance = createWorkflowInstance("main.xml");
  let callback;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      callback = bindRuntimeCallback(() => requireRuntimeContext().lifecycle.getStatus());
      return 1;
    },
  });

  await instance.lifecycle.run();
  assert.equal(instance.lifecycle.getStatus(), "completed");
  assert.equal(callback(), "completed");
});

test("task execution does not leak binding to the caller", async () => {
  const instance = createWorkflowInstance("main.xml");
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.notEqual(getRuntimeContext(), undefined);
      return 1;
    },
  });

  await instance.lifecycle.run();
  assert.equal(getRuntimeContext(), undefined);
});

test("an ownerless scheduler does not inherit another instance binding", async () => {
  const instance = createWorkflowInstance("main.xml");
  const nodes = createNodeRegistry();
  const tasks = createTaskRegistry("ownerless", nodes);
  const scheduler = createSequentialScheduler(createContext(), nodes, tasks);
  let inherited = "unset";

  nodes.register({
    key: "step-1",
    id: "plain",
    kind: "step",
    execute: () => {
      inherited = getRuntimeContext();
      return 1;
    },
  });

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      assert.equal(requireRuntimeContext().instanceId, instance.instanceId);
      await scheduler.run();
      return 1;
    },
  });

  await instance.lifecycle.run();
  assert.equal(inherited, undefined);
});

test("scope callables receive the child owner binding", async () => {
  const parent = createWorkflowInstance("main.xml");
  const child = createScopeInstance(parent, "process");
  let childInstanceId;

  registerNode(child, {
    key: "step-1",
    id: "calculate",
    execute: () => {
      childInstanceId = requireRuntimeContext().instanceId;
      return 2;
    },
  });
  registerNode(parent, {
    key: "scope-1",
    id: "process",
    kind: "scope",
    execute: async (_input, signal) => {
      assert.equal(requireRuntimeContext().instanceId, parent.instanceId);
      return child.lifecycle.run({ signal });
    },
  });

  await parent.lifecycle.run();
  assert.equal(childInstanceId, child.instanceId);
});

test("bound callbacks keep binding when invoked from an event emitter", async () => {
  const instance = createWorkflowInstance("main.xml");
  const emitter = new EventEmitter();
  const binding = createBinding(instance, "event-task", new AbortController().signal);
  const seen = createDeferred();

  runWithRuntimeContext(binding, () => {
    emitter.on(
      "tick",
      bindRuntimeCallback(() => {
        seen.resolve(requireRuntimeContext().taskId);
      }),
    );
  });

  emitter.emit("tick");
  assert.equal(await seen.promise, "event-task");
});

test("late bindings retain identity and status but detach execution state on every terminal path", async () => {
  for (const status of ["completed", "failed", "cancelled"]) {
    const owner = createWorkflowInstance("late.xml");
    const controller = new AbortController();
    let callback;
    let active;
    registerNode(owner, { key: "driver", execute() {
      active = requireRuntimeContext();
      callback = bindRuntimeCallback(() => requireRuntimeContext());
      if (status === "failed") throw new Error("stop");
      if (status === "cancelled") controller.abort();
      return 42;
    } });
    const run = owner.lifecycle.run({
      signal: controller.signal,
      resolveOutput() {
        assert.equal(callback().scheduler, owner.scheduler);
        assert.equal(callback().resources, owner.resources);
        return 42;
      },
    });
    if (status === "completed") assert.equal(await run, 42);
    else await assert.rejects(run);
    assert.equal(callback(), active);
    assert.equal(callback().instanceId, owner.instanceId);
    assert.equal(callback().lifecycle.getStatus(), status);
    assert.throws(() => callback().scheduler, /ended/);
    assert.throws(() => callback().resources, /ended/);
  }
});
