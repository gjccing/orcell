import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cancel,
  getSignal,
  invoke,
  releaseTask,
  unschedule,
  wait,
} from "orcell/runtime";
import { CancellationError } from "../dist/kernel/cancellation.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/kernel/container-instance.js";
import { bindRuntimeCallback } from "../dist/kernel/runtime-binding.js";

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

function observeSchedulerCompletion(instance) {
  const completed = createDeferred();
  const originalRun = instance.scheduler.run.bind(instance.scheduler);
  instance.scheduler.run = async () => {
    try {
      await originalRun();
      completed.resolve();
    } catch (error) {
      completed.reject(error);
      throw error;
    }
  };
  return completed.promise;
}

test("imports the public runtime control API from orcell/runtime", async () => {
  const runtime = await import("orcell/runtime");
  assert.equal(typeof runtime.invoke, "function");
  assert.equal(typeof runtime.wait, "function");
  assert.equal(typeof runtime.cancel, "function");
  assert.equal(typeof runtime.unschedule, "function");
  assert.equal(typeof runtime.getSignal, "function");
});

test("rejects every control operation without a runtime binding", async () => {
  assert.throws(() => invoke("prepare"));
  await assert.rejects(() => wait("task-1"));
  await assert.rejects(() => cancel("task-1"));
  assert.throws(() => unschedule("prepare"));
  assert.throws(() => getSignal());
});

test("default and explicit tasks can use the runtime control API", async () => {
  const instance = createWorkflowInstance("main.xml");
  const seen = [];

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      seen.push(["default", getSignal() === instance.tasks.list()[0].signal]);
      assert.equal(unschedule("later"), true);
      const taskId = invoke("later");
      seen.push(["default-invoke", typeof taskId === "string"]);
      return wait(taskId);
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "later",
    execute: () => {
      const task = instance.tasks.list().find((item) => item.snapshot().mode === "explicit");
      seen.push(["explicit", getSignal() === task.signal]);
      return 2;
    },
  });

  await instance.lifecycle.run();
  assert.deepEqual(seen, [
    ["default", true],
    ["default-invoke", true],
    ["explicit", true],
  ]);
});

test("invoke returns a task id without waiting for completion", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  let invokedId;
  let finished = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(unschedule("work"), true);
      invokedId = invoke("work");
      assert.equal(finished, false);
      return invokedId;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "work",
    execute: async () => {
      started.resolve();
      await gate.promise;
      finished = true;
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  assert.equal(typeof invokedId, "string");
  assert.equal(finished, false);
  assert.equal(
    instance.tasks.list().find((task) => task.taskId === invokedId).getStatus(),
    "running",
  );
  gate.resolve();
  await running;
  assert.equal(finished, true);
});

test("invoke does not remove the default schedule or publish nodes.id", async () => {
  const instance = createWorkflowInstance("main.xml");
  const order = [];

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      invoke("later");
      order.push("prepare");
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "later",
    execute: (_input) => {
      order.push("later");
      return order.length;
    },
  });

  await instance.lifecycle.run();
  assert.deepEqual(order, ["prepare", "later", "later"]);
  assert.equal(instance.context.snapshot().nodes.later, 3);
});

test("unschedule then invoke keeps the node callable", async () => {
  const instance = createWorkflowInstance("main.xml");
  let calls = 0;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      assert.equal(unschedule("handler"), true);
      return wait(invoke("handler"));
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "handler",
    execute: () => {
      calls += 1;
      return calls;
    },
  });

  await instance.lifecycle.run();
  assert.equal(calls, 1);
  assert.equal(instance.context.snapshot().nodes.prepare, 1);
});

test("wait returns an isolated task result", async () => {
  const instance = createWorkflowInstance("main.xml");
  const original = { n: 1 };

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      assert.equal(unschedule("work"), true);
      const taskId = invoke("work");
      const first = await wait(taskId);
      first.n = 9;
      const second = await wait(taskId);
      return second;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "work",
    execute: () => original,
  });

  await instance.lifecycle.run();
  assert.deepEqual(instance.context.snapshot().nodes.prepare, { n: 1 });
  assert.equal(original.n, 1);
});

test("wait propagates failure and cancellation errors unchanged", async () => {
  const instance = createWorkflowInstance("main.xml");
  const failure = new Error("work-failed");
  let seenFailure;
  let seenCancellation;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      assert.equal(unschedule("fail"), true);
      assert.equal(unschedule("slow"), true);
      const slowId = invoke("slow");
      const failedId = invoke("fail");
      try {
        await wait(failedId);
      } catch (error) {
        seenFailure = error;
      }
      try {
        await wait(slowId);
      } catch (error) {
        seenCancellation = error;
      }
      return "caught";
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "fail",
    execute: () => {
      throw failure;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "slow",
    execute: async (_input, signal) => {
      const aborted = createDeferred();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await aborted.promise;
      throw signal.reason;
    },
  });

  await assert.rejects(() => instance.lifecycle.run(), (reason) => reason === failure);
  assert.equal(seenFailure, failure);
  assert.equal(seenCancellation instanceof CancellationError, true);
});

test("cancel waits until the task actually finishes", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  let cancelFinished = false;
  let taskFinished = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      assert.equal(unschedule("slow"), true);
      const taskId = invoke("slow");
      await started.promise;
      const cancelling = cancel(taskId, "stop").then(() => {
        cancelFinished = true;
      });
      await Promise.resolve();
      assert.equal(cancelFinished, false);
      assert.equal(taskFinished, false);
      gate.resolve();
      await cancelling;
      assert.equal(taskFinished, true);
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "slow",
    execute: async (_input, signal) => {
      started.resolve();
      await gate.promise;
      taskFinished = true;
      if (signal.aborted) {
        throw signal.reason;
      }
      return 2;
    },
  });

  await instance.lifecycle.run();
  assert.equal(cancelFinished, true);
});

test("unschedule does not delete the node definition", async () => {
  const instance = createWorkflowInstance("main.xml");
  let ranDefault = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      assert.equal(unschedule("later"), true);
      assert.equal(unschedule("later"), false);
      return wait(invoke("later"));
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "later",
    execute: () => {
      ranDefault = true;
      return 4;
    },
  });

  await instance.lifecycle.run();
  assert.equal(instance.context.snapshot().nodes.prepare, 4);
  assert.equal(ranDefault, true);
  assert.notEqual(instance.registry.getById("later"), undefined);
});

test("parent child and sibling containers cannot operate across owners", async () => {
  const parent = createWorkflowInstance("main.xml");
  const child = createScopeInstance(parent, "process");
  const sibling = createScopeInstance(parent, "other");
  const ids = {};

  registerNode(child, {
    key: "step-1",
    id: "calculate",
    execute: () => {
      ids.child = child.tasks.list()[0].taskId;
      return 2;
    },
  });
  registerNode(sibling, {
    key: "step-1",
    id: "calculate",
    execute: () => {
      ids.sibling = sibling.tasks.list()[0].taskId;
      return 3;
    },
  });
  registerNode(parent, {
    key: "scope-1",
    id: "process",
    kind: "scope",
    execute: async (_input, signal) => child.lifecycle.run({ signal }),
  });
  registerNode(parent, {
    key: "scope-2",
    id: "other",
    kind: "scope",
    execute: async (_input, signal) => sibling.lifecycle.run({ signal }),
  });
  registerNode(parent, {
    key: "step-1",
    id: "collect",
    execute: async () => {
      ids.parent = parent.tasks
        .list()
        .find((task) => task.snapshot().nodeKey === "step-1").taskId;
      await assert.rejects(() => wait(ids.child));
      await assert.rejects(() => wait(ids.sibling));
      await assert.rejects(() => cancel(ids.child));
      assert.throws(() => invoke("calculate"));
      return 1;
    },
  });

  await parent.lifecycle.run();

  const childOnly = createScopeInstance(parent, "child-only");
  registerNode(childOnly, {
    key: "step-1",
    id: "local",
    execute: async () => {
      await assert.rejects(() => wait(ids.parent));
      assert.throws(() => invoke("collect"));
      return 5;
    },
  });
  await childOnly.lifecycle.run();
});

test("parallel tasks use the owner and signal from their own binding", async () => {
  const first = createWorkflowInstance("first.xml");
  const second = createWorkflowInstance("second.xml");
  const firstStarted = createDeferred();
  const secondStarted = createDeferred();
  const firstGate = createDeferred();
  const secondGate = createDeferred();
  const seen = [];

  function registerParallel(instance, label, started, gate) {
    registerNode(instance, {
      key: "step-1",
      id: "prepare",
      execute: () => {
        assert.equal(unschedule("left"), true);
        assert.equal(unschedule("right"), true);
        invoke("left");
        invoke("right");
        return label;
      },
    });
    registerNode(instance, {
      key: "step-2",
      id: "left",
      execute: async () => {
        const signal = getSignal();
        started.resolve();
        await gate.promise;
        seen.push([label, "left", signal === instance.tasks.list().find((task) => task.signal === signal).signal]);
        return invoke("mark");
      },
    });
    registerNode(instance, {
      key: "step-3",
      id: "right",
      execute: async () => {
        await started.promise;
        seen.push([label, "right", getSignal().aborted]);
        return label;
      },
    });
    registerNode(instance, {
      key: "step-4",
      id: "mark",
      execute: () => label,
    });
  }

  registerParallel(first, "first", firstStarted, firstGate);
  registerParallel(second, "second", secondStarted, secondGate);

  const firstRun = first.lifecycle.run();
  const secondRun = second.lifecycle.run();
  await firstStarted.promise;
  await secondStarted.promise;
  firstGate.resolve();
  secondGate.resolve();
  await Promise.all([firstRun, secondRun]);
  assert.deepEqual(
    seen.sort((left, right) => `${left[0]}:${left[1]}`.localeCompare(`${right[0]}:${right[1]}`)),
    [
      ["first", "left", true],
      ["first", "right", false],
      ["second", "left", true],
      ["second", "right", false],
    ],
  );
});

test("a completed step callback can still operate while the owner is running", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  let callback;
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = instance.resources.retain(() => {});
      callback = bindRuntimeCallback(() => wait(invoke("later")));
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "later",
    execute: () => 7,
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(await callback(), 7);
  await release();
  await running;
});

test("closing owners reject invoke and unschedule", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  let invokeError;
  let unscheduleError;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      invoke("slow");
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "slow",
    execute: async () => {
      started.resolve();
      await gate.promise;
      try {
        invoke("later");
      } catch (error) {
        invokeError = error;
      }
      try {
        unschedule("later");
      } catch (error) {
        unscheduleError = error;
      }
      return 2;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "later",
    execute: () => 3,
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  assert.equal(instance.lifecycle.getStatus(), "closing");
  gate.resolve();
  await cancelling;
  await assert.rejects(() => running);
  assert.equal(invokeError instanceof Error, true);
  assert.equal(unscheduleError instanceof Error, true);
});

test("closing owners still allow wait and cancel of existing tasks", async () => {
  const instance = createWorkflowInstance("main.xml");
  const workerStarted = createDeferred();
  const controllerStarted = createDeferred();
  const workerGate = createDeferred();
  const closing = createDeferred();
  let waited;
  let cancelled = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      invoke("worker");
      invoke("controller");
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "worker",
    execute: async () => {
      workerStarted.resolve();
      await workerGate.promise;
      return 2;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "controller",
    execute: async () => {
      controllerStarted.resolve();
      await workerStarted.promise;
      await closing.promise;
      const worker = instance.tasks.list().find((task) => task.snapshot().nodeKey === "step-2");
      await cancel(worker.taskId, "stop-worker");
      cancelled = true;
      try {
        waited = await wait(worker.taskId);
      } catch (error) {
        waited = error;
      }
      return 3;
    },
  });

  const running = instance.lifecycle.run();
  await controllerStarted.promise;
  await workerStarted.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  assert.equal(instance.lifecycle.getStatus(), "closing");
  closing.resolve();
  workerGate.resolve();
  await cancelling;
  await assert.rejects(() => running);
  assert.equal(cancelled, true);
  assert.equal(waited instanceof CancellationError || waited === 2, true);
});

test("terminal owners reject control operations", async () => {
  const instance = createWorkflowInstance("main.xml");
  let callback;
  let completedTaskId;
  let callbackTaskId;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      callbackTaskId = instance.tasks.list()[0].taskId;
      callback = bindRuntimeCallback(async () => {
        assert.throws(() => invoke("prepare"));
        assert.throws(() => unschedule("prepare"));
        await assert.rejects(
          () => wait(completedTaskId),
          (reason) =>
            reason instanceof Error &&
            reason.message ===
              "Cannot wait for or cancel a task unless the owner is running or closing",
        );
        await assert.rejects(
          () => cancel(completedTaskId),
          (reason) =>
            reason instanceof Error &&
            reason.message ===
              "Cannot wait for or cancel a task unless the owner is running or closing",
        );
        assert.equal(getSignal() instanceof AbortSignal, true);
      });
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "later",
    execute: () => {
      completedTaskId = instance.tasks
        .list()
        .find((task) => task.snapshot().nodeKey === "step-2").taskId;
      return 2;
    },
  });

  await instance.lifecycle.run();
  assert.equal(instance.lifecycle.getStatus(), "completed");
  assert.equal(
    instance.tasks.list().find((task) => task.taskId === completedTaskId).getStatus(),
    "completed",
  );
  assert.notEqual(completedTaskId, callbackTaskId);
  await callback();
});

test("getSignal returns the original task abort signal", async () => {
  const instance = createWorkflowInstance("main.xml");
  let sameSignal = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: (_input, signal) => {
      sameSignal = getSignal() === signal;
      return 1;
    },
  });

  await instance.lifecycle.run();
  assert.equal(sameSignal, true);
});

test("rejects waiting for or cancelling the current task", async () => {
  const instance = createWorkflowInstance("main.xml");
  let waitError;
  let cancelError;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      const taskId = instance.tasks.list()[0].taskId;
      try {
        await wait(taskId);
      } catch (error) {
        waitError = error;
      }
      try {
        await cancel(taskId);
      } catch (error) {
        cancelError = error;
      }
      return 1;
    },
  });

  await instance.lifecycle.run();
  assert.equal(waitError instanceof Error, true);
  assert.equal(cancelError instanceof Error, true);
});

test("public runtime API does not expose internal runtime state", async () => {
  const runtime = await import("orcell/runtime");
  assert.deepEqual(Object.keys(runtime).sort(), [
    "bindCallback",
    "cancel",
    "defer",
    "getSignal",
    "invoke",
    "releaseTask",
    "retain",
    "settle",
    "unschedule",
    "wait",
  ]);
  await assert.rejects(() => import("orcell/runtime/sequential-scheduler.js"));
  await assert.rejects(() => import("orcell/runtime-binding.js"));
  await assert.rejects(() => import("orcell/dist/kernel/container-instance.js"));
});

test("releaseTask preserves in-flight waits, isolated copies and published default data", async () => {
  const owner = createWorkflowInstance("release.xml");
  registerNode(owner, { key: "a", id: "a", execute: () => ({ n: 1 }) });
  registerNode(owner, { key: "driver", execute: async () => {
    const [published, current] = owner.tasks.list();
    assert.throws(() => releaseTask(current.taskId), /current task/);
    releaseTask(published.taskId);
    const id = invoke("a");
    assert.throws(() => releaseTask(id), /active task/);
    const one = wait(id);
    const two = wait(id);
    const value = await one;
    const three = wait(id);
    assert.equal(releaseTask(id), undefined);
    value.n = 2;
    assert.deepEqual(await two, { n: 1 });
    assert.deepEqual(await three, { n: 1 });
    assert.equal(owner.tasks.get(id), undefined);
    await assert.rejects(wait(id), /Unknown task id/);
    await assert.rejects(cancel(id), /Unknown task id/);
    assert.throws(() => releaseTask(id), /Unknown task id/);
  } });
  assert.deepEqual(await owner.lifecycle.run({
    resolveOutput: () => owner.context.snapshot().nodes.a,
  }), { n: 1 });
  assert.deepEqual(owner.tasks.list().map(t => t.snapshot().nodeKey), ["driver"]);
  assert.throws(() => releaseTask("missing"), /context is not available/);
});

test("only the owner can release, including after cancellation", async () => {
  const owner = createWorkflowInstance("release.xml");
  const other = createScopeInstance(owner);
  let id;
  registerNode(other, { key: "b", execute() {
    assert.throws(() => releaseTask(id), /Unknown task id/);
  } });
  registerNode(owner, { key: "driver", execute: async () => {
    unschedule("a");
    id = invoke("a");
    const waiting = wait(id);
    const cancelling = cancel(id, "stop");
    await other.lifecycle.run();
    await cancelling;
    releaseTask(id);
    await assert.rejects(waiting, CancellationError);
    assert.equal(owner.tasks.get(id), undefined);
  } });
  registerNode(owner, { key: "a", id: "a", execute: () => assert.fail() });
  await owner.lifecycle.run();
});

test("releaseTask during fail-fast closing cannot erase the failure", async () => {
  const owner = createWorkflowInstance("release.xml");
  const failure = new Error("child failed");
  let id;
  registerNode(owner, { key: "driver", execute: async () => {
    unschedule("a");
    id = invoke("a");
    try {
      await wait(id);
    } finally {
      releaseTask(id);
    }
  } });
  registerNode(owner, { key: "a", id: "a", execute: () => { throw failure; } });
  await assert.rejects(owner.lifecycle.run(), error => error === failure);
  assert.equal(owner.tasks.get(id), undefined);
  assert.equal(owner.tasks.getFailure().reason, failure);
});
