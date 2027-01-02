import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  bindCallback,
  cancel,
  getSignal,
  invoke,
  retain,
  unschedule,
  wait,
} from "orcell/runtime";
import { CancellationError } from "../dist/kernel/cancellation.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/kernel/container-instance.js";
import { getRuntimeContext } from "../dist/kernel/runtime-binding.js";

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

test("imports retain and bindCallback from orcell/runtime", async () => {
  const runtime = await import("orcell/runtime");
  assert.equal(typeof runtime.retain, "function");
  assert.equal(typeof runtime.bindCallback, "function");
});

test("rejects retain and bindCallback without a runtime binding", () => {
  assert.throws(() => retain(() => {}));
  assert.throws(() => bindCallback(() => {}));
});

test("retain rejects an invalid cleanup without creating a resource", async () => {
  const instance = createWorkflowInstance("main.xml");
  let retainError;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      try {
        retain("cleanup");
      } catch (error) {
        retainError = error;
      }
      assert.equal(instance.resources.hasActiveResources(), false);
      return 1;
    },
  });

  await instance.lifecycle.run();
  assert.equal(retainError instanceof Error, true);
  assert.equal(instance.resources.hasActiveResources(), false);
});

test("retained resources belong to the creating owner", async () => {
  const parent = createWorkflowInstance("main.xml");
  const child = createScopeInstance(parent, "process");
  let release;

  registerNode(child, {
    key: "step-1",
    id: "calculate",
    execute: () => {
      release = retain(() => {});
      assert.equal(child.resources.hasActiveResources(), true);
      assert.equal(parent.resources.hasActiveResources(), false);
      return 2;
    },
  });
  registerNode(parent, {
    key: "scope-1",
    id: "process",
    kind: "scope",
    execute: async (_input, signal) => child.lifecycle.run({ signal }),
  });

  const childScheduleCompleted = observeSchedulerCompletion(child);
  const childRun = child.lifecycle.run();
  await childScheduleCompleted;
  assert.equal(child.lifecycle.getStatus(), "running");
  assert.equal(child.resources.hasActiveResources(), true);
  assert.equal(parent.resources.hasActiveResources(), false);
  await release();
  await childRun;
  assert.equal(child.resources.hasActiveResources(), false);
});

test("a retained resource keeps the owner alive after the step completes", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = retain(() => {});
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  assert.equal(instance.tasks.list()[0].getStatus(), "completed");
  assert.equal(instance.lifecycle.getStatus(), "running");
  assert.equal(instance.resources.hasActiveResources(), true);
  await release();
  await running;
  assert.equal(instance.lifecycle.getStatus(), "completed");
});

test("repeated and concurrent release run cleanup once", async () => {
  const instance = createWorkflowInstance("main.xml");
  const cleanupStarted = createDeferred();
  const cleanupGate = createDeferred();
  let cleanups = 0;
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = retain(async () => {
        cleanups += 1;
        cleanupStarted.resolve();
        await cleanupGate.promise;
      });
      return 1;
    },
  });

  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  const first = release();
  const second = release();
  await cleanupStarted.promise;
  assert.equal(cleanups, 1);
  cleanupGate.resolve();
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  const thirdOutcome = await release();
  assert.equal(cleanups, 1);
  assert.equal(firstOutcome.status, "released");
  assert.equal(secondOutcome.status, "released");
  assert.equal(thirdOutcome.status, "released");
  await running;
});

test("owner does not finish before asynchronous cleanup completes", async () => {
  const instance = createWorkflowInstance("main.xml");
  const cleanupStarted = createDeferred();
  const cleanupGate = createDeferred();
  let release;
  let finished = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = retain(async () => {
        cleanupStarted.resolve();
        await cleanupGate.promise;
      });
      return 1;
    },
  });

  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const running = instance.lifecycle.run().then(() => {
    finished = true;
  });
  await defaultScheduleCompleted;
  const releasing = release();
  await cleanupStarted.promise;
  assert.equal(finished, false);
  assert.equal(instance.lifecycle.getStatus(), "running");
  cleanupGate.resolve();
  await releasing;
  await running;
  assert.equal(finished, true);
});

test("a release handle works without a runtime binding", async () => {
  const instance = createWorkflowInstance("main.xml");
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = retain(() => {});
      return 1;
    },
  });

  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  assert.equal(getRuntimeContext(), undefined);
  const outcome = await release();
  assert.equal(outcome.status, "released");
  await running;
});

test("release still targets the original resource under another binding", async () => {
  const first = createWorkflowInstance("first.xml");
  const second = createWorkflowInstance("second.xml");
  const firstReady = createDeferred();
  const secondReady = createDeferred();
  const releaseNow = createDeferred();
  let firstRelease;
  let secondRelease;
  let firstCleanups = 0;
  let secondCleanups = 0;

  registerNode(first, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      firstRelease = retain(() => {
        firstCleanups += 1;
      });
      firstReady.resolve();
      await releaseNow.promise;
      return 1;
    },
  });
  registerNode(second, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      secondRelease = retain(() => {
        secondCleanups += 1;
      });
      secondReady.resolve();
      await releaseNow.promise;
      const outcome = await firstRelease();
      assert.equal(outcome.status, "released");
      assert.equal(firstCleanups, 1);
      assert.equal(secondCleanups, 0);
      assert.equal(first.resources.hasActiveResources(), false);
      assert.equal(second.resources.hasActiveResources(), true);
      return 2;
    },
  });

  const firstRun = first.lifecycle.run();
  const secondRun = second.lifecycle.run();
  await firstReady.promise;
  await secondReady.promise;
  releaseNow.resolve();
  await firstRun;
  await secondRelease();
  await secondRun;
  assert.equal(firstCleanups, 1);
  assert.equal(secondCleanups, 1);
});

test("cleanup receives the binding captured at registration", async () => {
  const instance = createWorkflowInstance("main.xml");
  let registeredTaskId;
  let cleanupTaskId;
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      registeredTaskId = instance.tasks.list()[0].taskId;
      release = retain(() => {
        cleanupTaskId = getRuntimeContext()?.taskId;
      });
      return 1;
    },
  });

  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  assert.equal(getRuntimeContext(), undefined);
  await release();
  await running;
  assert.equal(cleanupTaskId, registeredTaskId);
});

test("cleanup failure keeps the original error and fails the owner", async () => {
  const instance = createWorkflowInstance("main.xml");
  const failure = new Error("cleanup-failed");
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = retain(() => {
        throw failure;
      });
      return 1;
    },
  });

  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  const outcome = await release();
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, failure);
  await assert.rejects(() => running, (reason) => reason === failure);
  assert.equal(instance.lifecycle.getStatus(), "failed");
});

test("owner failure automatically cleans retained resources", async () => {
  const instance = createWorkflowInstance("main.xml");
  const failure = new Error("step-failed");
  let cleaned = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      retain(() => {
        cleaned = true;
      });
      throw failure;
    },
  });

  await assert.rejects(() => instance.lifecycle.run(), (reason) => reason === failure);
  assert.equal(cleaned, true);
  assert.equal(instance.resources.hasActiveResources(), false);
});

test("owner cancellation automatically cleans retained resources", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  let cleaned = false;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      retain(() => {
        cleaned = true;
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
  await assert.rejects(() => running);
  assert.equal(cleaned, true);
});

test("closing and terminal owners reject retain", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  let closingError;
  let callback;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      callback = bindCallback(() => {
        retain(() => {});
      });
      started.resolve();
      await gate.promise;
      try {
        retain(() => {});
      } catch (error) {
        closingError = error;
      }
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  assert.equal(instance.lifecycle.getStatus(), "closing");
  gate.resolve();
  await cancelling;
  await assert.rejects(() => running);
  assert.equal(closingError instanceof Error, true);
  assert.throws(() => callback());
});

test("cleanup during closing cannot start new work", async () => {
  const instance = createWorkflowInstance("main.xml");
  const started = createDeferred();
  const gate = createDeferred();
  let invokeError;
  let unscheduleError;
  let retainError;
  let waited;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      invoke("slow");
      invoke("other");
      retain(async () => {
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
        try {
          retain(() => {});
        } catch (error) {
          retainError = error;
        }
        const slow = instance.tasks.list().find((task) => task.snapshot().nodeKey === "step-2");
        const other = instance.tasks.list().find((task) => task.snapshot().nodeKey === "step-4");
        try {
          waited = await wait(slow.taskId);
        } catch (error) {
          waited = error;
        }
        await cancel(other.taskId, "cleanup-cancel");
      });
      started.resolve();
      await gate.promise;
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "slow",
    execute: async (_input, signal) => {
      const aborted = createDeferred();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await aborted.promise;
      throw signal.reason;
    },
  });
  registerNode(instance, {
    key: "step-3",
    id: "later",
    execute: () => 3,
  });
  registerNode(instance, {
    key: "step-4",
    id: "other",
    execute: async (_input, signal) => {
      const aborted = createDeferred();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      await aborted.promise;
      throw signal.reason;
    },
  });

  const running = instance.lifecycle.run();
  await started.promise;
  const cancelling = instance.lifecycle.cancel("stop");
  gate.resolve();
  await cancelling;
  await assert.rejects(() => running);
  assert.equal(invokeError instanceof Error, true);
  assert.equal(unscheduleError instanceof Error, true);
  assert.equal(retainError instanceof Error, true);
  assert.equal(waited instanceof CancellationError, true);
  const slow = instance.tasks.list().find((task) => task.snapshot().nodeKey === "step-2");
  const other = instance.tasks.list().find((task) => task.snapshot().nodeKey === "step-4");
  assert.equal(slow.getStatus(), "cancelled");
  assert.equal(other.getStatus(), "cancelled");
  assert.equal(waited, slow.snapshot().reason);
});

test("bindCallback supports an external event emitter", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  const emitter = new EventEmitter();
  const seen = createDeferred();
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = retain(() => {});
      emitter.on(
        "tick",
        bindCallback(() => {
          seen.resolve(getSignal());
        }),
      );
      return 1;
    },
  });

  const running = instance.lifecycle.run();
  await defaultScheduleCompleted;
  emitter.emit("tick");
  assert.equal(await seen.promise, instance.tasks.list()[0].signal);
  await release();
  await running;
});

test("a callback can use the runtime API after the original step ends", async () => {
  const instance = createWorkflowInstance("main.xml");
  const defaultScheduleCompleted = observeSchedulerCompletion(instance);
  let callback;
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      release = retain(() => {});
      callback = bindCallback(() => wait(invoke("later")));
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

test("bindCallback does not keep the owner alive", async () => {
  const instance = createWorkflowInstance("main.xml");
  let callback;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      callback = bindCallback(() => 1);
      return 1;
    },
  });

  await instance.lifecycle.run();
  assert.equal(instance.lifecycle.getStatus(), "completed");
  assert.equal(callback(), 1);
});

test("callbacks cannot start new work after the owner ends", async () => {
  const instance = createWorkflowInstance("main.xml");
  let callback;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      callback = bindCallback(() => invoke("prepare"));
      return 1;
    },
  });

  await instance.lifecycle.run();
  assert.equal(instance.lifecycle.getStatus(), "completed");
  assert.throws(() => callback());
});

test("parent child and sibling resources stay isolated", async () => {
  const parent = createWorkflowInstance("main.xml");
  const child = createScopeInstance(parent, "process");
  const sibling = createScopeInstance(parent, "other");
  const releases = [];

  registerNode(parent, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      releases.push(retain(() => {}));
      assert.equal(parent.resources.hasActiveResources(), true);
      assert.equal(child.resources.hasActiveResources(), false);
      assert.equal(sibling.resources.hasActiveResources(), false);
      return 1;
    },
  });
  registerNode(child, {
    key: "step-1",
    id: "calculate",
    execute: () => {
      releases.push(retain(() => {}));
      assert.equal(child.resources.hasActiveResources(), true);
      assert.equal(sibling.resources.hasActiveResources(), false);
      return 2;
    },
  });
  registerNode(sibling, {
    key: "step-1",
    id: "calculate",
    execute: () => {
      releases.push(retain(() => {}));
      assert.equal(sibling.resources.hasActiveResources(), true);
      return 3;
    },
  });

  const parentReady = observeSchedulerCompletion(parent);
  const childReady = observeSchedulerCompletion(child);
  const siblingReady = observeSchedulerCompletion(sibling);
  const parentRun = parent.lifecycle.run();
  const childRun = child.lifecycle.run();
  const siblingRun = sibling.lifecycle.run();
  await Promise.all([parentReady, childReady, siblingReady]);
  assert.equal(releases.length, 3);
  await Promise.all(releases.map((release) => release()));
  await Promise.all([parentRun, childRun, siblingRun]);
});

test("public callbacks preserve this, arguments, return values, and errors", async () => {
  const instance = createWorkflowInstance("main.xml");
  const receiver = {
    prefix: "ok",
    read(value) {
      return `${this.prefix}:${value}`;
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

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: () => {
      read = bindCallback(receiver.read);
      fail = bindCallback(receiver.fail);
      reject = bindCallback(receiver.reject);
      return 1;
    },
  });

  await instance.lifecycle.run();
  assert.equal(read.call(receiver, 7), "ok:7");
  assert.throws(() => fail.call(receiver, error), (reason) => reason === error);
  await assert.rejects(() => reject.call(receiver, error), (reason) => reason === error);
});

test("release handles cannot be transferred as input data", async () => {
  const instance = createWorkflowInstance("main.xml");
  let isolationError;
  let targetRan = false;
  let cleaned = false;
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      release = retain(() => {
        cleaned = true;
      });
      assert.equal(unschedule("target"), true);
      try {
        invoke("target", { handle: release });
      } catch (error) {
        isolationError = error;
      }
      assert.equal(targetRan, false);
      assert.equal(
        instance.tasks.list().some((task) => task.snapshot().nodeKey === "step-2"),
        false,
      );
      const outcome = await release();
      assert.equal(outcome.status, "released");
      assert.equal(cleaned, true);
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "target",
    execute: () => {
      targetRan = true;
      return 2;
    },
  });

  await instance.lifecycle.run();
  assert.equal(isolationError instanceof Error, true);
  assert.equal(isolationError.name, "DataCloneError");
  assert.equal(targetRan, false);
  assert.equal(instance.resources.hasActiveResources(), false);
});

test("release handles cannot be transferred as output data", async () => {
  const instance = createWorkflowInstance("main.xml");
  let isolationError;
  let cleaned = false;
  let release;

  registerNode(instance, {
    key: "step-1",
    id: "prepare",
    execute: async () => {
      release = retain(() => {
        cleaned = true;
      });
      assert.equal(unschedule("worker"), true);
      const taskId = invoke("worker");
      try {
        await wait(taskId);
      } catch (error) {
        isolationError = error;
      }
      const outcome = await release();
      assert.equal(outcome.status, "released");
      assert.equal(cleaned, true);
      return 1;
    },
  });
  registerNode(instance, {
    key: "step-2",
    id: "worker",
    execute: () => release,
  });

  await assert.rejects(() => instance.lifecycle.run());
  assert.equal(isolationError instanceof Error, true);
  assert.equal(isolationError.name, "DataCloneError");
  const worker = instance.tasks.list().find((task) => task.snapshot().nodeKey === "step-2");
  assert.equal(worker.getStatus(), "failed");
  assert.equal(worker.snapshot().error.name, "DataCloneError");
  assert.equal(cleaned, true);
});

test("public runtime API export contains only confirmed functions", async () => {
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
  await assert.rejects(() => import("orcell/runtime/resource-registry.js"));
  await assert.rejects(() => import("orcell/runtime/sequential-scheduler.js"));
});

test("external abort racing an async release keeps the exact failure for late callers", async () => {
  const owner = createWorkflowInstance("cleanup.xml");
  const controller = new AbortController();
  const ready = createDeferred();
  const gate = createDeferred();
  const error = new Error("cleanup failed");
  let calls = 0;
  registerNode(owner, { key: "setup", execute() {
    ready.resolve(retain(async () => {
      calls++;
      await gate.promise;
      throw error;
    }));
  } });
  const run = owner.lifecycle.run({ signal: controller.signal });
  const release = await ready.promise;
  const first = release();
  controller.abort("stop");
  const second = release();
  assert.equal(owner.resources.hasActiveResources(), true);
  gate.resolve();
  await assert.rejects(run, reason => reason === error);
  const outcome = await first;
  assert.equal(outcome.error, error);
  assert.equal(await second, outcome);
  assert.equal(await release(), outcome);
  assert.equal(calls, 1);
  assert.equal(owner.resources.hasActiveResources(), false);
});
