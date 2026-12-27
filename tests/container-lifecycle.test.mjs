import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";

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

function snapshotsFor(instance, nodeKey) {
  return instance.tasks
    .list()
    .map((task) => task.snapshot())
    .filter((snapshot) => snapshot.nodeKey === nodeKey);
}

function assertOnlyExplicitTasks(instance, nodeKey) {
  const snapshots = snapshotsFor(instance, nodeKey);
  assert.equal(snapshots.length > 0, true);
  assert.equal(
    snapshots.every((snapshot) => snapshot.mode === "explicit"),
    true,
  );
  assert.equal(
    snapshots.some((snapshot) => snapshot.mode === "default"),
    false,
  );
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

function observeTaskWaits(instance) {
  const observed = new Map();
  const originalCreate = instance.tasks.create.bind(instance.tasks);
  instance.tasks.create = (nodeKey, mode) => {
    const task = originalCreate(nodeKey, mode);
    const startedWaiting = createDeferred();
    const originalWait = task.waitForOutcome.bind(task);
    task.waitForOutcome = () => {
      startedWaiting.resolve();
      return originalWait();
    };
    observed.set(task.taskId, startedWaiting.promise);
    return task;
  };
  return {
    waitUntilObserved(taskId) {
      const pending = observed.get(taskId);
      assert.notEqual(pending, undefined);
      return pending;
    },
  };
}

function explicitTask(instance, nodeKey) {
  return instance.tasks.list().find((task) => {
    const snapshot = task.snapshot();
    return snapshot.nodeKey === nodeKey && snapshot.mode === "explicit";
  });
}

test("starts in the created state", () => {
  const instance = createWorkflowInstance("main.xml");
  assert.equal(instance.lifecycle.getStatus(), "created");
});

test("follows the normal created to completed transition", async () => {
  const instance = createWorkflowInstance("main.xml");
  const seen = [];

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      seen.push(instance.lifecycle.getStatus());
      return 1;
    },
  });

  const result = await instance.lifecycle.run({
    initialize() {
      seen.push(instance.lifecycle.getStatus());
    },
    resolveOutput() {
      seen.push(instance.lifecycle.getStatus());
      return "done";
    },
  });

  assert.equal(result, "done");
  assert.equal(instance.lifecycle.getStatus(), "completed");
  assert.deepEqual(seen, ["running", "running", "closing"]);
});

test("completes an empty container", async () => {
  const instance = createWorkflowInstance("main.xml");
  const result = await instance.lifecycle.run();
  assert.equal(result, undefined);
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("waits for synchronous and asynchronous initialization", async () => {
  const syncInstance = createWorkflowInstance("sync.xml");
  let syncInitialized = false;
  await syncInstance.lifecycle.run({
    initialize() {
      syncInitialized = true;
    },
  });
  assert.equal(syncInitialized, true);

  const asyncInstance = createWorkflowInstance("async.xml");
  const gate = createDeferred();
  let asyncInitialized = false;
  const running = asyncInstance.lifecycle.run({
    async initialize() {
      await gate.promise;
      asyncInitialized = true;
    },
  });
  await Promise.resolve();
  assert.equal(asyncInitialized, false);
  gate.resolve();
  await running;
  assert.equal(asyncInitialized, true);
});

test("runs initialization before the default schedule", async () => {
  const instance = createWorkflowInstance("main.xml");
  const order = [];

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      order.push("schedule");
      return 1;
    },
  });

  await instance.lifecycle.run({
    initialize() {
      order.push("initialize");
    },
  });

  assert.deepEqual(order, ["initialize", "schedule"]);
});

test("allows initialization to register nodes", async () => {
  const instance = createWorkflowInstance("main.xml");
  let called = false;

  await instance.lifecycle.run({
    initialize() {
      registerNode(instance, {
        key: "step-1",
        id: "prepare",
        execute: () => {
          called = true;
          return 1;
        },
      });
    },
  });

  assert.equal(called, true);
  assert.equal(instance.tasks.list().length, 1);
});

test("waits for the default schedule to finish", async () => {
  const instance = createWorkflowInstance("main.xml");
  const gate = createDeferred();
  let finished = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      await gate.promise;
      finished = true;
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await Promise.resolve();
  assert.equal(finished, false);
  gate.resolve();
  await running;
  assert.equal(finished, true);
});

test("waits for a background task that was not explicitly awaited", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const taskWaits = observeTaskWaits(instance);
  const backgroundGate = createDeferred();
  const backgroundStarted = createDeferred();
  let backgroundTaskId;
  let backgroundFinished = false;
  let outputStarted = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("later"), true);
      backgroundTaskId = instance.scheduler.invoke("later", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "later",
    execute: async () => {
      backgroundStarted.resolve();
      await backgroundGate.promise;
      backgroundFinished = true;
      return 2;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "finish",
    execute: () => 3,
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputStarted = true;
      return "out";
    },
  });

  await backgroundStarted.promise;
  await defaultScheduleCompleted;
  assert.equal(backgroundFinished, false);
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(outputStarted, false);
  assert.equal(snapshotsFor(instance, "step-1")[0].status, "completed");
  assert.equal(snapshotsFor(instance, "step-1")[0].mode, "default");
  assert.equal(snapshotsFor(instance, "step-3")[0].status, "completed");
  assertOnlyExplicitTasks(instance, "step-2");

  backgroundGate.resolve();
  assert.equal(await running, "out");
  assert.equal(backgroundFinished, true);
  assert.equal(outputStarted, true);
  assert.equal(instance.lifecycle.getStatus(), "completed");
  assertOnlyExplicitTasks(instance, "step-2");
});

test("keeps waiting when a task creates another task during drain", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const taskWaits = observeTaskWaits(instance);
  const firstGate = createDeferred();
  const secondGate = createDeferred();
  const firstStarted = createDeferred();
  const secondStarted = createDeferred();
  let firstTaskId;
  let secondFinished = false;
  let outputStarted = false;

  registerNode(instance, {
    key: "step-0",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("first"), true);
      assert.equal(instance.scheduler.unschedule("second"), true);
      firstTaskId = instance.scheduler.invoke("first", {});
      return 0;
    },
  });
  registerNode(instance, {
    key: "step-1",
    id: "first",
    execute: async () => {
      firstStarted.resolve();
      await firstGate.promise;
      instance.scheduler.invoke("second", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "second",
    execute: async () => {
      secondStarted.resolve();
      await secondGate.promise;
      secondFinished = true;
      return 2;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "finish",
    execute: () => 3,
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputStarted = true;
      return "out";
    },
  });

  await firstStarted.promise;
  await defaultScheduleCompleted;
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(outputStarted, false);
  assert.equal(snapshotsFor(instance, "step-0")[0].status, "completed");
  assert.equal(snapshotsFor(instance, "step-3")[0].status, "completed");
  assert.equal(snapshotsFor(instance, "step-1")[0].status, "running");
  assertOnlyExplicitTasks(instance, "step-1");
  assert.equal(snapshotsFor(instance, "step-2").length, 0);

  firstGate.resolve();
  await secondStarted.promise;
  assert.equal(secondFinished, false);
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(outputStarted, false);
  assertOnlyExplicitTasks(instance, "step-1");
  assertOnlyExplicitTasks(instance, "step-2");

  secondGate.resolve();
  assert.equal(await running, "out");
  assert.equal(secondFinished, true);
  assert.equal(outputStarted, true);
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("evaluates output only after all tasks complete", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const taskWaits = observeTaskWaits(instance);
  const backgroundGate = createDeferred();
  const backgroundStarted = createDeferred();
  let backgroundTaskId;
  let outputStarted = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("later"), true);
      backgroundTaskId = instance.scheduler.invoke("later", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "later",
    execute: async () => {
      backgroundStarted.resolve();
      await backgroundGate.promise;
      return 2;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "finish",
    execute: () => 3,
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputStarted = true;
      return "out";
    },
  });

  await backgroundStarted.promise;
  await defaultScheduleCompleted;
  assert.equal(outputStarted, false);
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(snapshotsFor(instance, "step-3")[0].status, "completed");
  assertOnlyExplicitTasks(instance, "step-2");

  backgroundGate.resolve();
  assert.equal(await running, "out");
  assert.equal(outputStarted, true);
});

test("evaluates output while the container is closing", async () => {
  const instance = createWorkflowInstance("main.xml");
  let statusDuringOutput;

  await instance.lifecycle.run({
    resolveOutput() {
      statusDuringOutput = instance.lifecycle.getStatus();
      return 1;
    },
  });

  assert.equal(statusDuringOutput, "closing");
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("isolates the container output result", async () => {
  const instance = createWorkflowInstance("main.xml");
  const original = { n: 1 };

  const result = await instance.lifecycle.run({
    resolveOutput() {
      return original;
    },
  });

  original.n = 9;
  result.n = 8;
  assert.equal(original.n, 9);
  assert.equal(result.n, 8);
});

test("returns undefined when no output resolver is provided", async () => {
  const instance = createWorkflowInstance("main.xml");
  assert.equal(await instance.lifecycle.run({}), undefined);
});

test("rejects new invocations after closing", async () => {
  const instance = createWorkflowInstance("main.xml");
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  await instance.lifecycle.run({
    resolveOutput() {
      assert.throws(() => instance.scheduler.invoke("prepare", {}));
      return 1;
    },
  });

  assert.throws(() => instance.scheduler.invoke("prepare", {}));
});

test("rejects invoke when a supplied getter closes admission", () => {
  const instance = createWorkflowInstance("main.xml");
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  const supplied = {
    get value() {
      instance.scheduler.closeAdmission();
      return 1;
    },
  };

  assert.throws(() => instance.scheduler.invoke("prepare", supplied));
  assert.equal(instance.tasks.list().length, 0);
});

test("does not prevent waiting for an existing task after closing", async () => {
  const instance = createWorkflowInstance("main.xml");
  const gate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      await gate.promise;
      return 4;
    },
  });

  const taskId = instance.scheduler.invoke("prepare", {});
  instance.scheduler.closeAdmission();
  const waiting = instance.scheduler.wait(taskId);
  gate.resolve();
  assert.equal(await waiting, 4);
});

test("allows closeAdmission to be called repeatedly", () => {
  const instance = createWorkflowInstance("main.xml");
  instance.scheduler.closeAdmission();
  instance.scheduler.closeAdmission();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });
  assert.throws(() => instance.scheduler.invoke("prepare", {}));
});

test("rejects repeated and concurrent lifecycle run calls", async () => {
  const instance = createWorkflowInstance("main.xml");
  const gate = createDeferred();

  const first = instance.lifecycle.run({
    async initialize() {
      await gate.promise;
    },
  });
  await Promise.resolve();
  await assert.rejects(() => instance.lifecycle.run());
  gate.resolve();
  await first;
  await assert.rejects(() => instance.lifecycle.run());
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("fails when initialization fails", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("init-failed");
  let outputCalled = false;

  await assert.rejects(
    () =>
      instance.lifecycle.run({
        initialize() {
          throw error;
        },
        resolveOutput() {
          outputCalled = true;
          return 1;
        },
      }),
    (reason) => reason === error,
  );

  assert.equal(instance.lifecycle.getStatus(), "failed");
  assert.equal(outputCalled, false);
});

test("fails when the default schedule fails", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("schedule-failed");
  let outputCalled = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      throw error;
    },
  });

  await assert.rejects(
    () =>
      instance.lifecycle.run({
        resolveOutput() {
          outputCalled = true;
          return 1;
        },
      }),
    (reason) => reason === error,
  );

  assert.equal(instance.lifecycle.getStatus(), "failed");
  assert.equal(outputCalled, false);
});

test("fails when a background task fails", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("background-failed");
  const laterStarted = createDeferred();
  const laterGate = createDeferred();
  const finishStarted = createDeferred();
  const finishGate = createDeferred();
  let outputCalled = false;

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
    execute: async () => {
      laterStarted.resolve();
      await laterGate.promise;
      throw error;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "finish",
    execute: async () => {
      finishStarted.resolve();
      await finishGate.promise;
      return 3;
    },
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputCalled = true;
      return 1;
    },
  });
  await laterStarted.promise;
  await finishStarted.promise;
  laterGate.resolve();
  await explicitTask(instance, "step-2").waitForOutcome();
  assert.equal(instance.lifecycle.getStatus(), "closing");
  finishGate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
  assert.equal(outputCalled, false);
  assert.equal(snapshotsFor(instance, "step-1")[0].status, "completed");
  assert.equal(snapshotsFor(instance, "step-1")[0].mode, "default");
  assertOnlyExplicitTasks(instance, "step-2");
  assert.equal(snapshotsFor(instance, "step-2")[0].status, "failed");
});

test("fails the container when a background failure has no waiter", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("unobserved-background");
  const laterStarted = createDeferred();
  const laterGate = createDeferred();
  const finishStarted = createDeferred();
  const finishGate = createDeferred();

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
    execute: async () => {
      laterStarted.resolve();
      await laterGate.promise;
      throw error;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "finish",
    execute: async () => {
      finishStarted.resolve();
      await finishGate.promise;
      return 3;
    },
  });

  const running = instance.lifecycle.run();
  await laterStarted.promise;
  await finishStarted.promise;
  laterGate.resolve();
  finishGate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
  assert.equal(snapshotsFor(instance, "step-1")[0].status, "completed");
  assertOnlyExplicitTasks(instance, "step-2");
  assert.equal(snapshotsFor(instance, "step-2")[0].error, error);
});

test("waits for existing tasks to finish after a failure", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  const error = new Error("init-failed");
  let backgroundFinished = false;

  registerNode(instance, {
    key: "step-1",
    id: "later",
    execute: async () => {
      started.resolve();
      await gate.promise;
      backgroundFinished = true;
      return 1;
    },
  });

  const running = instance.lifecycle.run({
    async initialize() {
      instance.scheduler.invoke("later", {});
      await started.promise;
      throw error;
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(backgroundFinished, false);
  gate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(backgroundFinished, true);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("does not evaluate output after a failure", async () => {
  const instance = createWorkflowInstance("main.xml");
  let outputCalled = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      throw new Error("stop");
    },
  });

  await assert.rejects(() =>
    instance.lifecycle.run({
      resolveOutput() {
        outputCalled = true;
        return 1;
      },
    }),
  );
  assert.equal(outputCalled, false);
});

test("fails when output evaluation fails", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("output-failed");

  await assert.rejects(
    () =>
      instance.lifecycle.run({
        resolveOutput() {
          throw error;
        },
      }),
    (reason) => reason === error,
  );
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("fails when the output cannot be isolated", async () => {
  const instance = createWorkflowInstance("main.xml");

  await assert.rejects(() =>
    instance.lifecycle.run({
      resolveOutput() {
        return () => {};
      },
    }),
  );
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("preserves original failure reasons including undefined", async () => {
  const initInstance = createWorkflowInstance("init.xml");
  await assert.rejects(
    () =>
      initInstance.lifecycle.run({
        initialize() {
          throw undefined;
        },
      }),
    (reason) => reason === undefined,
  );
  assert.equal(initInstance.lifecycle.getStatus(), "failed");

  const taskInstance = createWorkflowInstance("task.xml");
  const laterStarted = createDeferred();
  const laterGate = createDeferred();
  const finishStarted = createDeferred();
  const finishGate = createDeferred();
  registerNode(taskInstance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(taskInstance.scheduler.unschedule("later"), true);
      taskInstance.scheduler.invoke("later", {});
      return 1;
    },
  });
  registerNode(taskInstance, {
    key: "step-2",
    id: "later",
    execute: async () => {
      laterStarted.resolve();
      await laterGate.promise;
      throw undefined;
    },
  });
  registerNode(taskInstance, {
    key: "step-3",
    id: "finish",
    execute: async () => {
      finishStarted.resolve();
      await finishGate.promise;
      return 3;
    },
  });

  const taskRunning = taskInstance.lifecycle.run();
  await laterStarted.promise;
  await finishStarted.promise;
  laterGate.resolve();
  finishGate.resolve();
  await assert.rejects(() => taskRunning, (reason) => reason === undefined);
  assert.equal(taskInstance.lifecycle.getStatus(), "failed");
  assert.equal(snapshotsFor(taskInstance, "step-1")[0].status, "completed");
  assertOnlyExplicitTasks(taskInstance, "step-2");
  assert.equal(snapshotsFor(taskInstance, "step-2")[0].status, "failed");
  assert.equal(snapshotsFor(taskInstance, "step-2")[0].error, undefined);
});

test("does not change a terminal lifecycle state", async () => {
  const completed = createWorkflowInstance("completed.xml");
  await completed.lifecycle.run();
  await assert.rejects(() => completed.lifecycle.run());
  assert.equal(completed.lifecycle.getStatus(), "completed");

  const failed = createWorkflowInstance("failed.xml");
  await assert.rejects(() =>
    failed.lifecycle.run({
      initialize() {
        throw new Error("nope");
      },
    }),
  );
  await assert.rejects(() => failed.lifecycle.run());
  assert.equal(failed.lifecycle.getStatus(), "failed");
});

test("isolates lifecycles across container instances", async () => {
  const first = createWorkflowInstance("a.xml");
  const second = createWorkflowInstance("b.xml");
  const child = createScopeInstance(first, "process");

  await first.lifecycle.run();

  assert.notEqual(first.lifecycle, second.lifecycle);
  assert.notEqual(first.lifecycle, child.lifecycle);
  assert.equal(first.lifecycle.getStatus(), "completed");
  assert.equal(second.lifecycle.getStatus(), "created");
  assert.equal(child.lifecycle.getStatus(), "created");
});

test("keeps the container running while a resource is retained", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  let release;
  let outputStarted = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = instance.resources.retain(() => {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "finish",
    execute: () => 2,
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputStarted = true;
      return "out";
    },
  });

  await defaultScheduleCompleted;
  assert.equal(instance.resources.hasActiveResources(), true);
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(outputStarted, false);
  assert.equal(snapshotsFor(instance, "step-1")[0].status, "completed");
  assert.equal(snapshotsFor(instance, "step-2")[0].status, "completed");

  await release();
  assert.equal(await running, "out");
  assert.equal(outputStarted, true);
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("completes only after the last resource is released", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  let firstRelease;
  let secondRelease;
  let outputStarted = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      firstRelease = instance.resources.retain(() => {});
      secondRelease = instance.resources.retain(() => {});
      return 1;
    },
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputStarted = true;
      return "out";
    },
  });

  await defaultScheduleCompleted;
  await firstRelease();
  assert.equal(instance.resources.hasActiveResources(), true);
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(outputStarted, false);

  await secondRelease();
  assert.equal(await running, "out");
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("allows explicit tasks while waiting for a resource", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const taskStarted = createDeferred();
  const taskGate = createDeferred();
  let release;
  let taskFinished = false;
  let outputStarted = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("worker"), true);
      release = instance.resources.retain(() => {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "worker",
    execute: async () => {
      taskStarted.resolve();
      await taskGate.promise;
      taskFinished = true;
      return 2;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "finish",
    execute: () => 3,
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputStarted = true;
      return "out";
    },
  });

  await defaultScheduleCompleted;
  assert.equal(instance.lifecycle.getStatus(), "running");
  instance.scheduler.invoke("worker", {});
  await taskStarted.promise;
  assert.equal(taskFinished, false);
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(outputStarted, false);

  await release();
  assert.equal(taskFinished, false);
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(outputStarted, false);
  assertOnlyExplicitTasks(instance, "step-2");

  taskGate.resolve();
  assert.equal(await running, "out");
  assert.equal(taskFinished, true);
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("rechecks managed tasks after a resource is released", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const taskStarted = createDeferred();
  const taskGate = createDeferred();
  let release;
  let outputStarted = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("worker"), true);
      release = instance.resources.retain(() => {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "worker",
    execute: async () => {
      taskStarted.resolve();
      await taskGate.promise;
      return 2;
    },
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputStarted = true;
      return "out";
    },
  });

  await defaultScheduleCompleted;
  instance.scheduler.invoke("worker", {});
  await taskStarted.promise;
  await release();
  assert.equal(instance.resources.hasActiveResources(), false);
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(outputStarted, false);

  taskGate.resolve();
  assert.equal(await running, "out");
  assert.equal(outputStarted, true);
});

test("closes task and resource admission together when closing", async () => {
  const instance = createWorkflowInstance("main.xml");
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  await instance.lifecycle.run({
    resolveOutput() {
      assert.equal(instance.lifecycle.getStatus(), "closing");
      assert.throws(() => instance.scheduler.invoke("prepare", {}));
      assert.throws(() => instance.resources.retain(() => {}));
      return 1;
    },
  });
});

test("disposes resources when initialization fails", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("init-failed");
  let cleaned = false;

  await assert.rejects(
    () =>
      instance.lifecycle.run({
        initialize() {
          instance.resources.retain(() => {
            cleaned = true;
          });
          throw error;
        },
      }),
    (reason) => reason === error,
  );

  assert.equal(cleaned, true);
  assert.equal(instance.resources.hasActiveResources(), false);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("disposes resources when a step fails", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("step-failed");
  let cleaned = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      instance.resources.retain(() => {
        cleaned = true;
      });
      throw error;
    },
  });

  await assert.rejects(() => instance.lifecycle.run(), (reason) => reason === error);
  assert.equal(cleaned, true);
  assert.equal(instance.resources.hasActiveResources(), false);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("disposes resources while draining tasks to avoid circular waits", {
  timeout: 1000,
}, async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const shutdown = createDeferred();
  const error = new Error("init-failed");
  let taskFinished = false;

  registerNode(instance, {
    key: "step-1",
    id: "later",
    execute: async () => {
      started.resolve();
      await shutdown.promise;
      taskFinished = true;
      return 1;
    },
  });

  await assert.rejects(
    () =>
      instance.lifecycle.run({
        async initialize() {
          instance.resources.retain(() => {
            shutdown.resolve();
          });
          instance.scheduler.invoke("later", {});
          await started.promise;
          throw error;
        },
      }),
    (reason) => reason === error,
  );

  assert.equal(taskFinished, true);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("evaluates output before final resource disposal", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const order = [];
  let cleanups = 0;
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = instance.resources.retain(() => {
        cleanups += 1;
        order.push("cleanup");
      });
      return 1;
    },
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      order.push("output");
      return "out";
    },
  });

  await defaultScheduleCompleted;
  await release();
  assert.equal(await running, "out");
  assert.deepEqual(order, ["cleanup", "output"]);
  assert.equal(cleanups, 1);
});

test("fails the container when resource cleanup fails", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const error = new Error("cleanup-failed");
  let outputCalled = false;
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = instance.resources.retain(() => {
        throw error;
      });
      return 1;
    },
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputCalled = true;
      return 1;
    },
  });

  await defaultScheduleCompleted;
  await release();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(outputCalled, false);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("does not overwrite an execution failure with a cleanup failure", async () => {
  const instance = createWorkflowInstance("main.xml");
  const executionError = new Error("execution-failed");
  const cleanupError = new Error("cleanup-failed");

  await assert.rejects(
    () =>
      instance.lifecycle.run({
        initialize() {
          instance.resources.retain(() => {
            throw cleanupError;
          });
          throw executionError;
        },
      }),
    (reason) => reason === executionError,
  );

  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("fails and cleans retained resources after an explicit task fails before the default schedule finishes", {
  timeout: 1000,
}, async () => {
  const instance = createWorkflowInstance("main.xml");
  const finishStarted = createDeferred();
  const finishGate = createDeferred();
  const explicitFailed = createDeferred();
  const error = new Error("explicit-before-schedule");
  let cleaned = false;
  let outputCalled = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("boom"), true);
      instance.resources.retain(() => {
        cleaned = true;
      });
      instance.scheduler.invoke("boom", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "boom",
    execute: async () => {
      await finishStarted.promise;
      explicitFailed.resolve();
      throw error;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "finish",
    execute: async () => {
      finishStarted.resolve();
      await finishGate.promise;
      return 3;
    },
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputCalled = true;
      return "out";
    },
  });

  await finishStarted.promise;
  await explicitFailed.promise;
  await Promise.resolve();
  assert.equal(snapshotsFor(instance, "step-2")[0].status, "failed");
  assert.equal(snapshotsFor(instance, "step-3")[0].status, "running");
  assert.equal(instance.lifecycle.getStatus(), "closing");
  assert.throws(() => instance.scheduler.invoke("prepare", {}));
  assert.throws(() => instance.resources.retain(() => {}));

  finishGate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(cleaned, true);
  assert.equal(outputCalled, false);
  assert.equal(instance.resources.hasActiveResources(), false);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("cleans remaining retained resources after a cleanup failure", {
  timeout: 1000,
}, async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const error = new Error("first-cleanup-failed");
  let firstRelease;
  let secondCleaned = false;
  let outputCalled = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      firstRelease = instance.resources.retain(() => {
        throw error;
      });
      instance.resources.retain(() => {
        secondCleaned = true;
      });
      return 1;
    },
  });

  const running = instance.lifecycle.run({
    resolveOutput() {
      outputCalled = true;
      return "out";
    },
  });

  await defaultScheduleCompleted;
  assert.equal(instance.resources.hasActiveResources(), true);
  await firstRelease();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(secondCleaned, true);
  assert.equal(outputCalled, false);
  assert.equal(instance.resources.hasActiveResources(), false);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("uses resource disposal to unblock waiting tasks after a known failure", {
  timeout: 1000,
}, async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const waiterStarted = createDeferred();
  const shutdown = createDeferred();
  const error = new Error("known-failure");
  let waiterFinished = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("waiter"), true);
      assert.equal(instance.scheduler.unschedule("boom"), true);
      instance.resources.retain(() => {
        shutdown.resolve();
      });
      instance.scheduler.invoke("waiter", {});
      instance.scheduler.invoke("boom", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "waiter",
    execute: async () => {
      waiterStarted.resolve();
      await shutdown.promise;
      waiterFinished = true;
      return 2;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "boom",
    execute: () => {
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  await waiterStarted.promise;
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(waiterFinished, true);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("enters closing and fails when a known failure reason is undefined", {
  timeout: 1000,
}, async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  let cleaned = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("boom"), true);
      instance.resources.retain(() => {
        cleaned = true;
      });
      instance.scheduler.invoke("boom", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "boom",
    execute: () => {
      throw undefined;
    },
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  await assert.rejects(() => running, (reason) => reason === undefined);
  assert.equal(cleaned, true);
  assert.equal(instance.lifecycle.getStatus(), "failed");
  assert.throws(() => instance.resources.retain(() => {}));
  assert.throws(() => instance.scheduler.invoke("prepare", {}));
});

test("isolates resources across parent child and sibling instances", () => {
  const parent = createWorkflowInstance("main.xml");
  const child = createScopeInstance(parent, "process");
  const sibling = createScopeInstance(parent, "process");

  parent.resources.retain(() => {});
  assert.equal(parent.resources.hasActiveResources(), true);
  assert.equal(child.resources.hasActiveResources(), false);
  assert.equal(sibling.resources.hasActiveResources(), false);

  child.resources.retain(() => {});
  assert.equal(child.resources.hasActiveResources(), true);
  assert.equal(sibling.resources.hasActiveResources(), false);
  assert.notEqual(parent.resources, child.resources);
  assert.notEqual(child.resources, sibling.resources);
});
