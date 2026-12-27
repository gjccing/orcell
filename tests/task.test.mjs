import { test } from "node:test";
import assert from "node:assert/strict";
import { createTask } from "../dist/runtime/task.js";

function createNamedNode() {
  return {
    key: "step-1",
    id: "calculate",
    kind: "step",
    execute: async () => 1,
  };
}

function createDeferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

test("creates a task with distinct identity fields", () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  const snapshot = task.snapshot();

  assert.equal(typeof task.taskId, "string");
  assert.notEqual(task.taskId, "");
  assert.equal(snapshot.taskId, task.taskId);
  assert.equal(snapshot.ownerInstanceId, "owner-1");
  assert.equal(snapshot.nodeKey, "step-1");
  assert.equal(snapshot.nodeId, "calculate");
  assert.equal(snapshot.nodeKind, "step");
  assert.equal(snapshot.mode, "default");
  assert.notEqual(snapshot.taskId, snapshot.nodeKey);
  assert.notEqual(snapshot.taskId, snapshot.nodeId);
  assert.notEqual(snapshot.taskId, snapshot.ownerInstanceId);
});

test("records default and explicit task modes", () => {
  const node = createNamedNode();
  assert.equal(createTask("owner-1", node, "default").snapshot().mode, "default");
  assert.equal(
    createTask("owner-1", node, "explicit").snapshot().mode,
    "explicit",
  );
});

test("starts in the pending state", () => {
  const snapshot = createTask("owner-1", createNamedNode(), "default").snapshot();
  assert.equal(snapshot.status, "pending");
  assert.equal(Object.hasOwn(snapshot, "result"), false);
  assert.equal(Object.hasOwn(snapshot, "error"), false);
});

test("allows the legal pending to running to completed transition", () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  assert.equal(task.snapshot().status, "running");
  task.complete({ n: 1 });
  assert.equal(task.snapshot().status, "completed");
  assert.deepEqual(task.snapshot().result, { n: 1 });
});

test("allows the legal pending to running to failed transition", () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  task.fail(new Error("boom"));
  assert.equal(task.snapshot().status, "failed");
});

test("rejects illegal state transitions without changing state", () => {
  const pending = createTask("owner-1", createNamedNode(), "default");
  assert.throws(() => pending.complete(1));
  assert.throws(() => pending.fail("nope"));
  assert.equal(pending.snapshot().status, "pending");

  const running = createTask("owner-1", createNamedNode(), "default");
  running.start();
  assert.throws(() => running.start());
  assert.equal(running.snapshot().status, "running");
});

test("does not allow terminal states to change", () => {
  const completed = createTask("owner-1", createNamedNode(), "default");
  completed.start();
  completed.complete(1);
  assert.throws(() => completed.start());
  assert.throws(() => completed.complete(2));
  assert.throws(() => completed.fail("later"));
  assert.equal(completed.snapshot().status, "completed");
  assert.equal(completed.snapshot().result, 1);

  const failed = createTask("owner-1", createNamedNode(), "default");
  failed.start();
  failed.fail("original");
  assert.throws(() => failed.start());
  assert.throws(() => failed.complete(2));
  assert.throws(() => failed.fail("later"));
  assert.equal(failed.snapshot().status, "failed");
  assert.equal(failed.snapshot().error, "original");
});

test("stores a completed result", () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  task.complete({ total: 25 });
  assert.deepEqual(task.snapshot().result, { total: 25 });
});

test("supports an undefined completed result", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  task.complete(undefined);
  const snapshot = task.snapshot();
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.result, undefined);

  const outcome = await task.waitForOutcome();
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.result, undefined);
});

test("preserves the original failure reason", () => {
  const error = new Error("step failed");
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  task.fail(error);
  assert.equal(task.snapshot().error, error);
});

test("preserves a non-error failure reason", () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  task.fail("plain-failure");
  assert.equal(task.snapshot().error, "plain-failure");
});

test("distinguishes failed undefined from completed undefined", async () => {
  const completed = createTask("owner-1", createNamedNode(), "default");
  completed.start();
  completed.complete(undefined);

  const failed = createTask("owner-1", createNamedNode(), "default");
  failed.start();
  failed.fail(undefined);

  assert.equal(completed.snapshot().status, "completed");
  assert.equal(failed.snapshot().status, "failed");
  assert.equal((await completed.waitForOutcome()).status, "completed");
  assert.equal((await failed.waitForOutcome()).status, "failed");
  assert.equal((await failed.waitForOutcome()).error, undefined);
});

test("isolates completed results on write and snapshot read", () => {
  const result = { n: 1 };
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  task.complete(result);

  result.n = 2;
  const snapshot = task.snapshot();
  snapshot.result.n = 3;

  assert.equal(result.n, 2);
  assert.equal(task.snapshot().result.n, 1);
});

test("rejects a non-cloneable completed result", () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  assert.throws(() => task.complete(() => {}));
});

test("rejects a shared memory completed result", () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  assert.throws(() => task.complete(new SharedArrayBuffer(4)));
});

test("keeps a task running when result isolation fails", () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  assert.throws(() => task.complete(() => {}));
  assert.equal(task.snapshot().status, "running");
  assert.equal(Object.hasOwn(task.snapshot(), "result"), false);
});

test("waits for an outcome that completes later", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  const gate = createDeferred();
  const pending = task.waitForOutcome();

  task.start();
  gate.resolve();
  await gate.promise;
  task.complete({ n: 4 });

  const outcome = await pending;
  assert.equal(outcome.status, "completed");
  assert.deepEqual(outcome.result, { n: 4 });
});

test("returns an existing outcome when waiting after completion", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  task.complete(9);

  const outcome = await task.waitForOutcome();
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.result, 9);
});

test("supports multiple waiters", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  const first = task.waitForOutcome();
  const second = task.waitForOutcome();

  task.start();
  task.fail("shared-failure");

  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  assert.equal(firstOutcome.status, "failed");
  assert.equal(secondOutcome.status, "failed");
  assert.equal(firstOutcome.error, "shared-failure");
  assert.equal(secondOutcome.error, "shared-failure");
});

test("isolates completed results across waiters", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();
  task.complete({ n: 1 });

  const first = await task.waitForOutcome();
  const second = await task.waitForOutcome();
  first.result.n = 8;

  assert.equal(second.result.n, 1);
  assert.equal(task.snapshot().result.n, 1);
});

test("rejects fail() reentered from a result getter", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  const first = task.waitForOutcome();
  const second = task.waitForOutcome();
  task.start();

  const result = {
    get value() {
      task.fail("reentered");
      return 1;
    },
  };

  assert.throws(() => task.complete(result));
  assert.equal(task.snapshot().status, "running");

  task.complete({ value: 3 });
  const snapshot = task.snapshot();
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);

  assert.equal(snapshot.status, "completed");
  assert.deepEqual(snapshot.result, { value: 3 });
  assert.equal(firstOutcome.status, "completed");
  assert.equal(secondOutcome.status, "completed");
  assert.deepEqual(firstOutcome.result, { value: 3 });
  assert.deepEqual(secondOutcome.result, { value: 3 });
});

test("rejects complete() reentered from a result getter", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  const pending = task.waitForOutcome();
  task.start();

  const result = {
    get value() {
      task.complete({ value: 2 });
      return 1;
    },
  };

  assert.throws(() => task.complete(result));
  assert.equal(task.snapshot().status, "running");

  task.fail("after-reentry");
  const outcome = await pending;
  assert.equal(task.snapshot().status, "failed");
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, "after-reentry");
});

test("completes normally when a getter catches a reentrant mutation error", () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  task.start();

  const result = {
    get value() {
      try {
        task.fail("reentered");
      } catch {
        // Keep isolation going after the rejected reentry.
      }
      return 7;
    },
  };

  task.complete(result);
  assert.equal(task.snapshot().status, "completed");
  assert.deepEqual(task.snapshot().result, { value: 7 });
});

test("can complete or fail after a failed result isolation", () => {
  const completed = createTask("owner-1", createNamedNode(), "default");
  completed.start();
  assert.throws(() => completed.complete(() => {}));
  assert.equal(completed.snapshot().status, "running");
  completed.complete({ ok: true });
  assert.equal(completed.snapshot().status, "completed");
  assert.deepEqual(completed.snapshot().result, { ok: true });

  const failed = createTask("owner-1", createNamedNode(), "default");
  failed.start();
  assert.throws(() => failed.complete(new SharedArrayBuffer(4)));
  assert.equal(failed.snapshot().status, "running");
  failed.fail("isolation-failed");
  assert.equal(failed.snapshot().status, "failed");
  assert.equal(failed.snapshot().error, "isolation-failed");
});

test("gives waiting waiters a consistent isolated completed result", async () => {
  const task = createTask("owner-1", createNamedNode(), "default");
  const first = task.waitForOutcome();
  const second = task.waitForOutcome();
  task.start();
  task.complete({ n: 1 });

  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  firstOutcome.result.n = 9;

  assert.equal(firstOutcome.status, "completed");
  assert.equal(secondOutcome.status, "completed");
  assert.equal(secondOutcome.result.n, 1);
  assert.equal(task.snapshot().result.n, 1);
});

test("does not create an unhandled rejection when a failed task has no waiter", async () => {
  const seen = [];
  const onUnhandled = (reason) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const task = createTask("owner-1", createNamedNode(), "default");
    task.start();
    task.fail(new Error("unobserved"));
    await Promise.resolve();
    assert.deepEqual(seen, []);
    assert.equal(task.snapshot().status, "failed");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
