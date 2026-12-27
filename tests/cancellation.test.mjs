import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CancellationError,
  isCancellationFailure,
  toCancellationError,
} from "../dist/runtime/cancellation.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";
import { createTask } from "../dist/runtime/task.js";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createNamedNode() {
  return {
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: async () => 1,
  };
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

test("reuses an existing CancellationError instead of wrapping it", () => {
  const original = new CancellationError("stop");
  assert.equal(toCancellationError(original), original);
  const created = toCancellationError("stop");
  assert.equal(created instanceof CancellationError, true);
  assert.equal(created.reason, "stop");
});

test("gives each task an independent AbortSignal", () => {
  const first = createTask("owner-1", createNamedNode(), "default");
  const second = createTask("owner-1", createNamedNode(), "explicit");
  assert.notEqual(first.signal, second.signal);
  first.requestCancellation("one");
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
});

test("cancels a pending task without executing its callable", async () => {
  const instance = createWorkflowInstance("main.xml");
  let called = false;
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      called = true;
      return 1;
    },
  });

  const taskId = instance.scheduler.invoke("prepare", {});
  const task = instance.tasks.get(taskId);
  task.requestCancellation("stop");
  assert.equal(task.snapshot().status, "cancelled");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(called, false);
  await instance.scheduler.cancel(taskId);
  assert.equal(called, false);
});

test("delivers AbortSignal to a running task without ending it early", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  let sawAbort = false;
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async (_input, signal) => {
      started.resolve();
      await gate.promise;
      sawAbort = signal.aborted;
      return 1;
    },
  });

  const taskId = instance.scheduler.invoke("prepare", {});
  await started.promise;
  const task = instance.tasks.get(taskId);
  task.requestCancellation("stop");
  assert.equal(task.signal.aborted, true);
  assert.equal(task.snapshot().status, "running");

  gate.resolve();
  await instance.scheduler.cancel(taskId);
  assert.equal(sawAbort, true);
  assert.equal(task.snapshot().status, "cancelled");
});

test("waits for a running callable to finish after cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      return 1;
    },
  });

  const taskId = instance.scheduler.invoke("prepare", {});
  await started.promise;
  const cancelling = instance.scheduler.cancel(taskId, "stop");
  let settled = false;
  void cancelling.then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(instance.tasks.get(taskId).snapshot().status, "running");

  gate.resolve();
  await cancelling;
  assert.equal(instance.tasks.get(taskId).snapshot().status, "cancelled");
});

test("does not publish a cancelled task result", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      return 7;
    },
  });

  const running = instance.scheduler.run();
  await started.promise;
  const task = instance.tasks.list()[0];
  task.requestCancellation("stop");
  gate.resolve();
  await running;
  assert.equal(task.snapshot().status, "cancelled");
  assert.equal(instance.context.snapshot().nodes.prepare, undefined);
});

test("cancels after result isolation without publishing the result", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      started.resolve();
      return {
        get value() {
          instance.tasks.list()[0].requestCancellation("during-isolation");
          return 1;
        },
      };
    },
  });

  const running = instance.scheduler.run();
  await started.promise;
  await running;
  const task = instance.tasks.list()[0];
  assert.equal(task.snapshot().status, "cancelled");
  assert.equal(instance.context.snapshot().nodes.prepare, undefined);
});

test("keeps the first cancellation reason across repeated requests", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  task.requestCancellation("first");
  task.requestCancellation("second");
  assert.equal(task.signal.reason.reason, "first");
  task.finishCancellation();
  const outcome = await task.waitForOutcome();
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.reason.reason, "first");
});

test("does not rewrite a terminal task on cancellation", async () => {
  const completed = createTask("owner-1", createNamedNode(), "default");
  completed.start();
  completed.complete(1);
  completed.requestCancellation("later");
  assert.equal(completed.snapshot().status, "completed");

  const failed = createTask("owner-1", createNamedNode(), "default");
  failed.start();
  failed.fail("original");
  failed.requestCancellation("later");
  assert.equal(failed.snapshot().status, "failed");
  assert.equal(failed.snapshot().error, "original");
});

test("wait throws the CancellationError for a cancelled task", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      return 1;
    },
  });

  const taskId = instance.scheduler.invoke("prepare", {});
  await started.promise;
  const waiting = instance.scheduler.wait(taskId);
  const cancelling = instance.scheduler.cancel(taskId, "stop");
  gate.resolve();
  await cancelling;
  await assert.rejects(() => waiting, (reason) => {
    return reason instanceof CancellationError && reason.reason === "stop";
  });
});

test("does not overwrite an independent execution error with cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  const error = new Error("independent");
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      throw error;
    },
  });

  const taskId = instance.scheduler.invoke("prepare", {});
  await started.promise;
  instance.tasks.get(taskId).requestCancellation("stop");
  gate.resolve();
  await assert.rejects(() => instance.scheduler.wait(taskId), (reason) => reason === error);
  assert.equal(instance.tasks.get(taskId).snapshot().status, "failed");
});

test("cancelling one task does not cancel other independent tasks", async () => {
  const instance = createWorkflowInstance("main.xml");
  const firstStarted = createDeferred();
  const secondStarted = createDeferred();
  const firstGate = createDeferred();
  const secondGate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "first",
    execute: async () => {
      firstStarted.resolve();
      await firstGate.promise;
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "second",
    execute: async () => {
      secondStarted.resolve();
      await secondGate.promise;
      return 2;
    },
  });

  const firstId = instance.scheduler.invoke("first", {});
  const secondId = instance.scheduler.invoke("second", {});
  await Promise.all([firstStarted.promise, secondStarted.promise]);
  const cancelling = instance.scheduler.cancel(firstId, "stop");
  firstGate.resolve();
  await cancelling;
  assert.equal(instance.tasks.get(secondId).snapshot().status, "running");
  secondGate.resolve();
  assert.equal(await instance.scheduler.wait(secondId), 2);
});

test("continues the default schedule after a default task is cancelled", async () => {
  const instance = createWorkflowInstance("main.xml");
  const firstStarted = createDeferred();
  const firstGate = createDeferred();
  let secondRan = false;
  registerNode(instance, {
    key: "step-1",
    id: "first",
    execute: async () => {
      firstStarted.resolve();
      await firstGate.promise;
      return 1;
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

  const running = instance.scheduler.run();
  await firstStarted.promise;
  const firstTask = instance.tasks.list()[0];
  firstTask.requestCancellation("stop");
  firstGate.resolve();
  await running;
  assert.equal(firstTask.snapshot().status, "cancelled");
  assert.equal(secondRan, true);
});

test("closes admission when the container is cancelled", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  assert.equal(instance.lifecycle.getStatus(), "closing");
  assert.throws(() => instance.scheduler.invoke("prepare", {}));
  assert.throws(() => instance.resources.retain(() => {}));
  gate.resolve();
  await cancelling;
  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
  assert.equal(instance.lifecycle.getStatus(), "cancelled");
});

test("stops later default nodes after container cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const firstStarted = createDeferred();
  const firstGate = createDeferred();
  let secondRan = false;
  registerNode(instance, {
    key: "step-1",
    id: "first",
    execute: async () => {
      firstStarted.resolve();
      await firstGate.promise;
      return 1;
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
  const cancelling = instance.lifecycle.cancel("stop");
  firstGate.resolve();
  await cancelling;
  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
  assert.equal(secondRan, false);
});

test("requests cancellation on every active task", async () => {
  const instance = createWorkflowInstance("main.xml");
  const firstStarted = createDeferred();
  const secondStarted = createDeferred();
  const firstGate = createDeferred();
  const secondGate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "first",
    execute: async (_input, signal) => {
      firstStarted.resolve();
      await firstGate.promise;
      assert.equal(signal.aborted, true);
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "second",
    execute: async (_input, signal) => {
      secondStarted.resolve();
      await secondGate.promise;
      assert.equal(signal.aborted, true);
      return 2;
    },
  });

  instance.scheduler.invoke("first", {});
  instance.scheduler.invoke("second", {});
  const running = instance.lifecycle.run();
  await Promise.all([firstStarted.promise, secondStarted.promise]);
  const cancelling = instance.lifecycle.cancel("stop");
  assert.equal(instance.tasks.list().every((task) => task.signal.aborted), true);
  firstGate.resolve();
  secondGate.resolve();
  await cancelling;
  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
});

test("disposes resources while draining tasks during cancellation", {
  timeout: 1000,
}, async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const shutdown = createDeferred();
  let taskFinished = false;
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      instance.resources.retain(() => {
        shutdown.resolve();
      });
      started.resolve();
      await shutdown.promise;
      taskFinished = true;
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  await cancelling;
  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
  assert.equal(taskFinished, true);
});

test("cancels a container that is still retained by a resource", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  let cleaned = false;
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      instance.resources.retain(() => {
        cleaned = true;
      });
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  assert.equal(instance.resources.hasActiveResources(), true);
  assert.equal(instance.lifecycle.getStatus(), "running");
  await instance.lifecycle.cancel("stop");
  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
  assert.equal(cleaned, true);
  assert.equal(instance.lifecycle.getStatus(), "cancelled");
});

test("does not enter a terminal state before cleanup finishes", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const cleanupStarted = createDeferred();
  const cleanupGate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      instance.resources.retain(async () => {
        cleanupStarted.resolve();
        await cleanupGate.promise;
      });
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  const cancelling = instance.lifecycle.cancel("stop");
  await cleanupStarted.promise;
  assert.equal(instance.lifecycle.getStatus(), "closing");
  cleanupGate.resolve();
  await cancelling;
  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
  assert.equal(instance.lifecycle.getStatus(), "cancelled");
});

test("cancels during initialization without starting the default schedule", async () => {
  const instance = createWorkflowInstance("main.xml");
  const initStarted = createDeferred();
  const initGate = createDeferred();
  let scheduled = false;
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      scheduled = true;
      return 1;
    },
  });

  const running = instance.lifecycle.run({
    async initialize() {
      initStarted.resolve();
      await initGate.promise;
    },
  });
  await initStarted.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  assert.equal(scheduled, false);
  initGate.resolve();
  await cancelling;
  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
  assert.equal(scheduled, false);
});

test("cancels during output evaluation without publishing success", async () => {
  const instance = createWorkflowInstance("main.xml");
  const outputStarted = createDeferred();
  const outputGate = createDeferred();
  const running = instance.lifecycle.run({
    async resolveOutput() {
      outputStarted.resolve();
      await outputGate.promise;
      return "out";
    },
  });
  await outputStarted.promise;
  assert.equal(instance.lifecycle.getStatus(), "closing");
  const cancelling = instance.lifecycle.cancel("stop");
  outputGate.resolve();
  await cancelling;
  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
  assert.equal(instance.lifecycle.getStatus(), "cancelled");
});

test("propagates a parent AbortSignal into a child lifecycle", async () => {
  const parent = createWorkflowInstance("main.xml");
  const child = createScopeInstance(parent, "process");
  const started = createDeferred();
  const gate = createDeferred();
  registerNode(child, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      return 1;
    },
  });

  const controller = new AbortController();
  const running = child.lifecycle.run({ signal: controller.signal });
  await started.promise;
  controller.abort("parent-stop");
  gate.resolve();
  await assert.rejects(() => running, (reason) => {
    return reason instanceof CancellationError && reason.reason === "parent-stop";
  });
  assert.equal(child.lifecycle.getStatus(), "cancelled");
});

test("does not initialize when the parent signal is already aborted", async () => {
  const child = createScopeInstance(createWorkflowInstance("main.xml"), "process");
  let initialized = false;
  const controller = new AbortController();
  controller.abort("already-stopped");
  await assert.rejects(
    () =>
      child.lifecycle.run({
        signal: controller.signal,
        initialize() {
          initialized = true;
        },
      }),
    (reason) =>
      reason instanceof CancellationError && reason.reason === "already-stopped",
  );
  assert.equal(initialized, false);
  assert.equal(child.lifecycle.getStatus(), "cancelled");
});

test("removes the abort listener after the lifecycle ends", async () => {
  const instance = createWorkflowInstance("main.xml");
  const controller = new AbortController();
  let added = 0;
  let removed = 0;
  const originalAdd = controller.signal.addEventListener.bind(controller.signal);
  const originalRemove = controller.signal.removeEventListener.bind(
    controller.signal,
  );
  controller.signal.addEventListener = (...args) => {
    added += 1;
    return originalAdd(...args);
  };
  controller.signal.removeEventListener = (...args) => {
    removed += 1;
    return originalRemove(...args);
  };

  await instance.lifecycle.run({ signal: controller.signal });
  assert.equal(added, 1);
  assert.equal(removed, 1);
});

test("does not overwrite an existing failure with a later cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const error = new Error("init-failed");
  await assert.rejects(
    () =>
      instance.lifecycle.run({
        initialize() {
          throw error;
        },
      }),
    (reason) => reason === error,
  );
  await instance.lifecycle.cancel("stop");
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("does not hide a cleanup failure that happens during cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const error = new Error("cleanup-failed");
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      instance.resources.retain(() => {
        throw error;
      });
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  const cancelling = instance.lifecycle.cancel("stop");
  await cancelling;
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("rejects cancellation of unknown or foreign task ids", async () => {
  const first = createWorkflowInstance("a.xml");
  const second = createWorkflowInstance("b.xml");
  registerNode(first, {
    key: "step-1",
    id: "prepare",
    execute: () => 1,
  });
  const taskId = first.scheduler.invoke("prepare", {});
  await assert.rejects(() => first.scheduler.cancel("missing"));
  await assert.rejects(() => second.scheduler.cancel(taskId));
});

test("rejects cancel on a container that has not started", async () => {
  const instance = createWorkflowInstance("main.xml");
  await assert.rejects(() => instance.lifecycle.cancel("stop"));
  assert.equal(instance.lifecycle.getStatus(), "created");
});

test("cancels when initialization rejects with the parent signal reason", async () => {
  const instance = createWorkflowInstance("main.xml");
  const initStarted = createDeferred();
  const controller = new AbortController();
  let scheduled = false;
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      scheduled = true;
      return 1;
    },
  });

  const running = instance.lifecycle.run({
    signal: controller.signal,
    async initialize() {
      initStarted.resolve();
      await new Promise((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          reject(controller.signal.reason);
        });
      });
    },
  });

  await initStarted.promise;
  controller.abort("parent-stop");
  await assert.rejects(() => running, (reason) => {
    return reason instanceof CancellationError && reason.reason === "parent-stop";
  });
  assert.equal(scheduled, false);
  assert.equal(instance.lifecycle.getStatus(), "cancelled");
});

test("cancels when output evaluation rejects with the parent signal reason", async () => {
  const instance = createWorkflowInstance("main.xml");
  const outputStarted = createDeferred();
  const controller = new AbortController();
  const running = instance.lifecycle.run({
    signal: controller.signal,
    async resolveOutput() {
      outputStarted.resolve();
      await new Promise((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          reject(controller.signal.reason);
        });
      });
    },
  });

  await outputStarted.promise;
  controller.abort("output-stop");
  await assert.rejects(() => running, (reason) => {
    return reason instanceof CancellationError && reason.reason === "output-stop";
  });
  assert.equal(instance.lifecycle.getStatus(), "cancelled");
});

test("classifies an AbortError caused by the parent signal as cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const initStarted = createDeferred();
  const controller = new AbortController();
  const running = instance.lifecycle.run({
    signal: controller.signal,
    async initialize() {
      initStarted.resolve();
      await new Promise((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          const abortError = new Error("The operation was aborted");
          abortError.name = "AbortError";
          abortError.cause = controller.signal.reason;
          reject(abortError);
        });
      });
    },
  });

  await initStarted.promise;
  controller.abort("abort-cause");
  assert.equal(
    isCancellationFailure(
      Object.assign(new Error("The operation was aborted"), {
        name: "AbortError",
        cause: controller.signal.reason,
      }),
      controller.signal,
    ),
    true,
  );

  await assert.rejects(() => running, (reason) => reason instanceof CancellationError);
  assert.equal(instance.lifecycle.getStatus(), "cancelled");
});

test("keeps an independent execution error failed during cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const initStarted = createDeferred();
  const controller = new AbortController();
  const error = new Error("independent-init");
  const running = instance.lifecycle.run({
    signal: controller.signal,
    async initialize() {
      initStarted.resolve();
      await new Promise((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          reject(error);
        });
      });
    },
  });

  await initStarted.promise;
  controller.abort("parent-stop");
  await assert.rejects(() => running, (reason) => reason === error);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("keeps the original failure when error metadata getters throw", () => {
  const controller = new AbortController();
  controller.abort("stop");
  const error = new Error("original");
  Object.defineProperty(error, "name", {
    get() {
      throw new Error("name-threw");
    },
  });
  Object.defineProperty(error, "cause", {
    get() {
      throw new Error("cause-threw");
    },
  });

  assert.equal(isCancellationFailure(error, controller.signal), false);
  assert.equal(error.message, "original");
});

test("cancels when inspecting the cancellation reason prototype throws", async () => {
  const reason = new Proxy(Object.create(null), {
    getPrototypeOf() {
      throw new Error("prototype-threw");
    },
  });
  const wrapped = toCancellationError(reason);
  assert.equal(wrapped instanceof CancellationError, true);
  assert.equal(wrapped.reason, reason);

  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const cancelling = instance.lifecycle.cancel(reason);
  gate.resolve();
  await cancelling;
  await assert.rejects(() => running, (error) => {
    return error instanceof CancellationError && error.reason === reason;
  });
  assert.equal(instance.lifecycle.getStatus(), "cancelled");
});

test("fails when initialization throws undefined after cancel", async () => {
  const instance = createWorkflowInstance("main.xml");
  const initStarted = createDeferred();
  const initGate = createDeferred();
  const running = instance.lifecycle.run({
    async initialize() {
      initStarted.resolve();
      await initGate.promise;
      throw undefined;
    },
  });

  await initStarted.promise;
  const cancelling = instance.lifecycle.cancel();
  initGate.resolve();
  await assert.rejects(() => running, (reason) => reason === undefined);
  await cancelling;
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("fails when initialization throws an independent string matching the cancel reason", async () => {
  const instance = createWorkflowInstance("main.xml");
  const initStarted = createDeferred();
  const initGate = createDeferred();
  const running = instance.lifecycle.run({
    async initialize() {
      initStarted.resolve();
      await initGate.promise;
      throw "stop";
    },
  });

  await initStarted.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  initGate.resolve();
  await assert.rejects(() => running, (reason) => reason === "stop");
  await cancelling;
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("still classifies the parent signal abort reason as cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const initStarted = createDeferred();
  const controller = new AbortController();
  const running = instance.lifecycle.run({
    signal: controller.signal,
    async initialize() {
      initStarted.resolve();
      await new Promise((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          reject(controller.signal.reason);
        });
      });
    },
  });

  await initStarted.promise;
  controller.abort("parent-reason");
  await assert.rejects(() => running, (reason) => {
    return (
      reason instanceof CancellationError && reason.reason === "parent-reason"
    );
  });
  assert.equal(instance.lifecycle.getStatus(), "cancelled");
});

test("does not rewrite a task-confirmed failure after lifecycle cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      started.resolve();
      await gate.promise;
      throw "stop";
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  gate.resolve();
  await assert.rejects(() => running, (reason) => reason === "stop");
  await cancelling;
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("does not let an abort listener restart a pending cancelled task", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.signal.addEventListener("abort", () => {
    assert.throws(() => task.start());
  });

  task.requestCancellation("stop");
  assert.equal(task.snapshot().status, "cancelled");
  assert.equal(task.signal.aborted, true);
  const outcome = await task.waitForOutcome();
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.reason, task.signal.reason);
  assert.equal(outcome.reason, task.snapshot().reason);
  assert.equal(outcome.reason.reason, "stop");
});

test("treats a thrown signal reason as task cancellation", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async (_input, signal) => {
      started.resolve();
      await gate.promise;
      throw signal.reason;
    },
  });

  const taskId = instance.scheduler.invoke("prepare", {});
  await started.promise;
  const cancelling = instance.scheduler.cancel(taskId, "stop");
  gate.resolve();
  await cancelling;
  assert.equal(instance.tasks.get(taskId).snapshot().status, "cancelled");
});
