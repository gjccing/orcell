import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";
import { createNodeRegistry } from "../dist/runtime/node-registry.js";
import { createResourceRegistry } from "../dist/runtime/resource-registry.js";
import { createTaskRegistry } from "../dist/runtime/task-registry.js";
import { CancellationError } from "../dist/runtime/cancellation.js";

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

function explicitTask(instance, nodeKey) {
  return instance.tasks.list().find((task) => {
    const snapshot = task.snapshot();
    return snapshot.nodeKey === nodeKey && snapshot.mode === "explicit";
  });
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

test("default task failure triggers shutdown", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("default-failed");
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      throw error;
    },
  });

  await assert.rejects(() => instance.lifecycle.run(), (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("background failure starts shutdown before the default schedule finishes", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const laterStarted = createDeferred();
  const laterGate = createDeferred();
  const finishStarted = createDeferred();
  const finishGate = createDeferred();
  const error = new Error("background-during-schedule");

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
  await explicitTask(instance, "step-2").waitForOutcome();
  assert.equal(instance.lifecycle.getStatus(), "closing");
  const scheduleState = await Promise.race([
    defaultScheduleCompleted.then(
      () => "finished",
      () => "finished",
    ),
    Promise.resolve("pending"),
  ]);
  assert.equal(scheduleState, "pending");
  finishGate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
});

test("background failure shuts down the owner without a waiter", async () => {
  const instance = createWorkflowInstance("main.xml");
  const laterStarted = createDeferred();
  const laterGate = createDeferred();
  const finishStarted = createDeferred();
  const finishGate = createDeferred();
  const error = new Error("no-waiter");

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
});

test("background failure during resource retention waiting starts shutdown", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const laterStarted = createDeferred();
  const laterGate = createDeferred();
  const error = new Error("retention-background");
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("later"), true);
      release = instance.resources.retain(() => {});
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

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  await laterStarted.promise;
  assert.equal(instance.lifecycle.getStatus(), "running");
  laterGate.resolve();
  await explicitTask(instance, "step-2").waitForOutcome();
  assert.equal(instance.lifecycle.getStatus(), "closing");
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.resources.hasActiveResources(), false);
  void release;
});

test("explicit task created during retention waiting can fail the owner", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const error = new Error("retention-explicit");
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("boom"), true);
      release = instance.resources.retain(() => {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "boom",
    execute: () => {
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  assert.equal(instance.lifecycle.getStatus(), "running");
  instance.scheduler.invoke("boom", {});
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
  void release;
});

test("cleanup failure during the default schedule starts shutdown", async () => {
  const instance = createWorkflowInstance("main.xml");
  const finishStarted = createDeferred();
  const finishGate = createDeferred();
  const error = new Error("cleanup-during-schedule");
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
  registerNode(instance, {
    key: "step-2",
    id: "finish",
    execute: async () => {
      finishStarted.resolve();
      await finishGate.promise;
      return 2;
    },
  });

  const running = instance.lifecycle.run();
  await finishStarted.promise;
  const releasing = release();
  await Promise.resolve();
  assert.equal(instance.lifecycle.getStatus(), "closing");
  finishGate.resolve();
  await releasing;
  await assert.rejects(() => running, (reason) => reason === error);
});

test("failure immediately closes task and resource admission", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  const error = new Error("close-admission");

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  gate.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(instance.lifecycle.getStatus(), "closing");
  assert.throws(() => instance.scheduler.invoke("prepare", {}));
  assert.throws(() => instance.resources.retain(() => {}));
  await assert.rejects(() => running, (reason) => reason === error);
});

test("failure does not execute later default nodes", async () => {
  const instance = createWorkflowInstance("main.xml");
  const firstStarted = createDeferred();
  const firstGate = createDeferred();
  const error = new Error("stop-later-nodes");
  let secondRan = false;

  registerNode(instance, {
    key: "step-1",
    id: "first",
    execute: async () => {
      firstStarted.resolve();
      await firstGate.promise;
      throw error;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "second",
    execute: () => {
      secondRan = true;
      return 2;
    },
  });

  const running = instance.lifecycle.run();
  await firstStarted.promise;
  firstGate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(secondRan, false);
});

test("failure cancels other pending and running tasks", async () => {
  const instance = createWorkflowInstance("main.xml");
  const runningStarted = createDeferred();
  const boomStarted = createDeferred();
  const boomGate = createDeferred();
  const error = new Error("cancel-others");
  let runningCancelled = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("hold"), true);
      assert.equal(instance.scheduler.unschedule("boom"), true);
      instance.scheduler.invoke("hold", {});
      instance.scheduler.invoke("boom", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "hold",
    execute: async (_input, signal) => {
      runningStarted.resolve();
      await new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          runningCancelled = true;
          resolve();
        });
      });
      return 2;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "boom",
    execute: async () => {
      boomStarted.resolve();
      await boomGate.promise;
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await runningStarted.promise;
  await boomStarted.promise;
  boomGate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(runningCancelled, true);
  assert.equal(snapshotsFor(instance, "step-2")[0].status, "cancelled");
});

test("cleanup and task drain run in parallel after failure", {
  timeout: 1000,
}, async () => {
  const instance = createWorkflowInstance("main.xml");
  const waiterStarted = createDeferred();
  const shutdown = createDeferred();
  const error = new Error("parallel-drain");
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
    execute: async () => {
      await waiterStarted.promise;
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await waiterStarted.promise;
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(waiterFinished, true);
});

test("an uncooperative task keeps the container closing", async () => {
  const instance = createWorkflowInstance("main.xml");
  const holdStarted = createDeferred();
  const holdGate = createDeferred();
  const boomStarted = createDeferred();
  const boomGate = createDeferred();
  const error = new Error("uncooperative");

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("hold"), true);
      assert.equal(instance.scheduler.unschedule("boom"), true);
      instance.scheduler.invoke("hold", {});
      instance.scheduler.invoke("boom", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "hold",
    execute: async () => {
      holdStarted.resolve();
      await holdGate.promise;
      return 2;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "boom",
    execute: async () => {
      boomStarted.resolve();
      await boomGate.promise;
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await holdStarted.promise;
  await boomStarted.promise;
  boomGate.resolve();
  await explicitTask(instance, "step-3").waitForOutcome();
  assert.equal(instance.lifecycle.getStatus(), "closing");
  holdGate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("container stays closing until cleanup finishes", async () => {
  const instance = createWorkflowInstance("main.xml");
  const cleanupStarted = createDeferred();
  const cleanupGate = createDeferred();
  const error = new Error("wait-cleanup");

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      instance.resources.retain(async () => {
        cleanupStarted.resolve();
        await cleanupGate.promise;
      });
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await cleanupStarted.promise;
  assert.equal(instance.lifecycle.getStatus(), "closing");
  cleanupGate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("failure does not evaluate output", async () => {
  const instance = createWorkflowInstance("main.xml");
  let outputCalled = false;
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      throw new Error("no-output");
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

test("catching wait errors does not clear owner failure", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  const error = new Error("caught-wait");
  let taskId;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("boom"), true);
      taskId = instance.scheduler.invoke("boom", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "boom",
    execute: async () => {
      started.resolve();
      await gate.promise;
      throw error;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "finish",
    execute: async () => 3,
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const waiting = instance.scheduler.wait(taskId).catch((reason) => reason);
  gate.resolve();
  assert.equal(await waiting, error);
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("keeps the first observed execution failure", async () => {
  const instance = createWorkflowInstance("main.xml");
  const firstStarted = createDeferred();
  const secondStarted = createDeferred();
  const firstGate = createDeferred();
  const secondGate = createDeferred();
  const firstError = new Error("first-failure");
  const secondError = new Error("second-failure");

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
      firstStarted.resolve();
      await firstGate.promise;
      throw firstError;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "second",
    execute: async () => {
      secondStarted.resolve();
      await secondGate.promise;
      throw secondError;
    },
  });

  const running = instance.lifecycle.run();
  await firstStarted.promise;
  await secondStarted.promise;
  firstGate.resolve();
  await Promise.resolve();
  secondGate.resolve();
  await assert.rejects(() => running, (reason) => reason === firstError);
});

test("execution failure wins over cleanup failure", async () => {
  const instance = createWorkflowInstance("main.xml");
  const executionError = new Error("execution-wins");
  const cleanupError = new Error("cleanup-loses");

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

test("independent execution failure during cancellation fails the container", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  const error = new Error("during-cancel");

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  gate.resolve();
  await cancelling;
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("cleanup failure during cancellation fails the container", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  const error = new Error("cleanup-during-cancel");

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      instance.resources.retain(() => {
        throw error;
      });
      started.resolve();
      await gate.promise;
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  gate.resolve();
  await cancelling;
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("cancelling a single task does not fail the owner", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  let taskId;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("later"), true);
      taskId = instance.scheduler.invoke("later", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "later",
    execute: async (_input, signal) => {
      started.resolve();
      await new Promise((resolve) => {
        signal.addEventListener("abort", resolve);
      });
      return 2;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  await instance.scheduler.cancel(taskId, "stop");
  assert.equal(await running, undefined);
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("preserves an undefined failure reason", async () => {
  const instance = createWorkflowInstance("main.xml");
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      throw undefined;
    },
  });

  await assert.rejects(
    () => instance.lifecycle.run(),
    (reason) => reason === undefined,
  );
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("repeated and reentrant shutdown keeps a single terminal result", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  const error = new Error("reentrant-shutdown");

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const firstCancel = instance.lifecycle.cancel("stop");
  const secondCancel = instance.lifecycle.cancel("again");
  gate.resolve();
  await firstCancel;
  await secondCancel;
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
  await instance.lifecycle.cancel("after");
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("child scope failure propagates to the parent task and lifecycle", async () => {
  const parent = createWorkflowInstance("main.xml");
  const error = new Error("child-failed");

  registerNode(parent, {
    key: "scope-1",
    id: "process",
    kind: "scope",
    execute: async (_input, signal) => {
      const child = createScopeInstance(parent, "process");
      registerNode(child, {
        key: "step-1",
        id: "calculate",
        execute: () => {
          throw error;
        },
      });
      return child.lifecycle.run({ signal });
    },
  });

  await assert.rejects(() => parent.lifecycle.run(), (reason) => reason === error);
  assert.equal(parent.lifecycle.getStatus(), "failed");
});

test("parent waits for child cleanup before failing", async () => {
  const parent = createWorkflowInstance("main.xml");
  const cleanupStarted = createDeferred();
  const cleanupGate = createDeferred();
  const error = new Error("child-cleanup");
  let childCleaned = false;

  registerNode(parent, {
    key: "scope-1",
    id: "process",
    kind: "scope",
    execute: async (_input, signal) => {
      const child = createScopeInstance(parent, "process");
      registerNode(child, {
        key: "step-1",
        id: "calculate",
        execute: () => {
          child.resources.retain(async () => {
            cleanupStarted.resolve();
            await cleanupGate.promise;
            childCleaned = true;
          });
          throw error;
        },
      });
      return child.lifecycle.run({ signal });
    },
  });

  const running = parent.lifecycle.run();
  await cleanupStarted.promise;
  assert.equal(parent.lifecycle.getStatus(), "running");
  assert.equal(childCleaned, false);
  cleanupGate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(childCleaned, true);
});

test("drains tasks created while waiting for managed work", async () => {
  const instance = createWorkflowInstance("main.xml");
  const firstStarted = createDeferred();
  const firstGate = createDeferred();
  const secondStarted = createDeferred();
  const secondGate = createDeferred();
  let secondFinished = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      assert.equal(instance.scheduler.unschedule("first"), true);
      assert.equal(instance.scheduler.unschedule("second"), true);
      instance.scheduler.invoke("first", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "first",
    execute: async () => {
      firstStarted.resolve();
      await firstGate.promise;
      instance.scheduler.invoke("second", {});
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "second",
    execute: async () => {
      secondStarted.resolve();
      await secondGate.promise;
      secondFinished = true;
      return 2;
    },
  });

  const running = instance.lifecycle.run();
  await firstStarted.promise;
  firstGate.resolve();
  await secondStarted.promise;
  assert.equal(secondFinished, false);
  assert.equal(instance.lifecycle.getStatus(), "running");
  secondGate.resolve();
  assert.equal(await running, undefined);
  assert.equal(secondFinished, true);
});

test("registry notification does not lose committed changes", async () => {
  const nodes = createNodeRegistry();
  nodes.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: async () => 1,
  });
  const tasks = createTaskRegistry("owner-1", nodes);
  const resources = createResourceRegistry();
  const seen = [];

  tasks.subscribe(() => {
    seen.push(["task", tasks.list().length, tasks.list()[0]?.getStatus()]);
  });
  resources.subscribe(() => {
    seen.push(["resource", resources.hasActiveResources()]);
  });

  const task = tasks.create("step-1", "explicit");
  assert.deepEqual(seen[0], ["task", 1, "pending"]);
  task.start();
  task.fail("boom");
  assert.deepEqual(seen[1], ["task", 1, "failed"]);

  const release = resources.retain(() => {});
  assert.deepEqual(seen[2], ["resource", true]);
  await release();
  assert.equal(resources.hasActiveResources(), false);
});

test("lifecycle unsubscribes after it ends", async () => {
  const instance = createWorkflowInstance("main.xml");
  let taskNotifications = 0;
  let resourceNotifications = 0;
  const originalTaskSubscribe = instance.tasks.subscribe.bind(instance.tasks);
  const originalResourceSubscribe = instance.resources.subscribe.bind(
    instance.resources,
  );
  instance.tasks.subscribe = (listener) => {
    const unsubscribe = originalTaskSubscribe(() => {
      taskNotifications += 1;
      listener();
    });
    return unsubscribe;
  };
  instance.resources.subscribe = (listener) => {
    const unsubscribe = originalResourceSubscribe(() => {
      resourceNotifications += 1;
      listener();
    });
    return unsubscribe;
  };

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });

  await instance.lifecycle.run();
  const taskCount = taskNotifications;
  const resourceCount = resourceNotifications;
  instance.tasks.create("step-1", "explicit");
  instance.resources.closeAdmission();
  assert.equal(taskNotifications, taskCount);
  assert.equal(resourceNotifications, resourceCount);
});

test("repeated state changes do not accumulate settlement waiters", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  let release;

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
    id: "later",
    execute: () => 2,
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  for (let index = 0; index < 5; index += 1) {
    const taskId = instance.scheduler.invoke("later", {});
    await instance.scheduler.wait(taskId);
  }
  await release();
  assert.equal(await running, undefined);
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("normal lifecycle completion still waits for background work", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();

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
      started.resolve();
      await gate.promise;
      return 2;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  assert.equal(instance.lifecycle.getStatus(), "running");
  gate.resolve();
  assert.equal(await running, undefined);
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("parent cancellation signal cancels the child lifecycle", async () => {
  const parent = createWorkflowInstance("main.xml");
  const childStarted = createDeferred();

  registerNode(parent, {
    key: "scope-1",
    id: "process",
    kind: "scope",
    execute: async (_input, signal) => {
      const child = createScopeInstance(parent, "process");
      registerNode(child, {
        key: "step-1",
        id: "calculate",
        execute: async (_childInput, childSignal) => {
          childStarted.resolve();
          await new Promise((resolve) => {
            childSignal.addEventListener("abort", resolve);
          });
          return 1;
        },
      });
      return child.lifecycle.run({ signal });
    },
  });

  const running = parent.lifecycle.run();
  await childStarted.promise;
  const cancelling = parent.lifecycle.cancel("stop");
  await cancelling;
  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
  assert.equal(parent.lifecycle.getStatus(), "cancelled");
});

test("observes a failed explicit task that existed before lifecycle start", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("preexisting-task");
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      throw error;
    },
  });

  const taskId = instance.scheduler.invoke("prepare", {});
  await assert.rejects(() => instance.scheduler.wait(taskId), (reason) => reason === error);
  await assert.rejects(() => instance.lifecycle.run(), (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("observes a resource cleanup failure that existed before lifecycle start", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("preexisting-cleanup");
  const release = instance.resources.retain(() => {
    throw error;
  });

  await release();
  await assert.rejects(() => instance.lifecycle.run(), (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("does not run initialization when a failure already exists", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("skip-init");
  let initialized = false;
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      throw error;
    },
  });

  const taskId = instance.scheduler.invoke("prepare", {});
  await assert.rejects(() => instance.scheduler.wait(taskId), (reason) => reason === error);
  await assert.rejects(
    () =>
      instance.lifecycle.run({
        initialize() {
          initialized = true;
        },
      }),
    (reason) => reason === error,
  );
  assert.equal(initialized, false);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("cleans retained resources when a failure already exists", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("preexisting-with-retain");
  let cleaned = false;
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      throw error;
    },
  });

  instance.resources.retain(() => {
    cleaned = true;
  });
  const taskId = instance.scheduler.invoke("prepare", {});
  await assert.rejects(() => instance.scheduler.wait(taskId), (reason) => reason === error);
  await assert.rejects(() => instance.lifecycle.run(), (reason) => reason === error);
  assert.equal(cleaned, true);
  assert.equal(instance.resources.hasActiveResources(), false);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("task creation listener errors do not affect task execution", async () => {
  const nodes = createNodeRegistry();
  nodes.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: async () => 1,
  });
  const tasks = createTaskRegistry("owner-1", nodes);
  tasks.subscribe(() => {
    throw new Error("create-listener");
  });

  const task = tasks.create("step-1", "explicit");
  assert.equal(task.getStatus(), "pending");
  task.start();
  task.complete(1);
  const outcome = await task.waitForOutcome();
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.result, 1);
});

test("task terminal listener errors do not change the task outcome", async () => {
  const nodes = createNodeRegistry();
  nodes.register({
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: async () => 1,
  });
  const tasks = createTaskRegistry("owner-1", nodes);
  const task = tasks.create("step-1", "explicit");
  tasks.subscribe(() => {
    throw new Error("terminal-listener");
  });

  task.start();
  task.fail("original");
  const outcome = await task.waitForOutcome();
  assert.equal(task.getStatus(), "failed");
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, "original");
});

test("resource notification listener errors do not change the cleanup outcome", async () => {
  const resources = createResourceRegistry();
  resources.subscribe(() => {
    throw new Error("resource-listener");
  });

  const release = resources.retain(() => {});
  const outcome = await release();
  assert.equal(outcome.status, "released");
  assert.equal(resources.hasActiveResources(), false);
  assert.equal(resources.getFailure(), undefined);
});

test("a throwing earlier listener does not prevent lifecycle failure shutdown", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  const error = new Error("observed-after-throw");

  instance.tasks.subscribe(() => {
    throw new Error("earlier-task-listener");
  });
  instance.resources.subscribe(() => {
    throw new Error("earlier-resource-listener");
  });

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      throw error;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  gate.resolve();
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
  assert.throws(() => instance.scheduler.invoke("prepare", {}));
});
