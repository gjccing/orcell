import { test } from "node:test";
import assert from "node:assert/strict";
import { createResourceRegistry } from "../dist/runtime/resource-registry.js";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("retain does not execute cleanup", () => {
  const registry = createResourceRegistry();
  let cleaned = false;

  registry.retain(() => {
    cleaned = true;
  });

  assert.equal(cleaned, false);
  assert.equal(registry.hasActiveResources(), true);
});

test("registers the same cleanup function as independent resources", async () => {
  const registry = createResourceRegistry();
  let cleanups = 0;
  const cleanup = () => {
    cleanups += 1;
  };

  const first = registry.retain(cleanup);
  const second = registry.retain(cleanup);

  assert.equal(registry.hasActiveResources(), true);
  await first();
  assert.equal(cleanups, 1);
  assert.equal(registry.hasActiveResources(), true);
  await second();
  assert.equal(cleanups, 2);
  assert.equal(registry.hasActiveResources(), false);
});

test("releases a resource with synchronous cleanup", async () => {
  const registry = createResourceRegistry();
  let cleaned = false;
  const release = registry.retain(() => {
    cleaned = true;
  });

  const outcome = await release();
  assert.equal(cleaned, true);
  assert.deepEqual(outcome, { status: "released" });
  assert.equal(registry.hasActiveResources(), false);
});

test("releases a resource with asynchronous cleanup", async () => {
  const registry = createResourceRegistry();
  const gate = createDeferred();
  let cleaned = false;
  const release = registry.retain(async () => {
    await gate.promise;
    cleaned = true;
  });

  const releasing = release();
  await Promise.resolve();
  assert.equal(cleaned, false);
  assert.equal(registry.hasActiveResources(), true);

  gate.resolve();
  assert.deepEqual(await releasing, { status: "released" });
  assert.equal(cleaned, true);
  assert.equal(registry.hasActiveResources(), false);
});

test("keeps a resource active while cleanup is running", async () => {
  const registry = createResourceRegistry();
  const started = createDeferred();
  const gate = createDeferred();
  const release = registry.retain(async () => {
    started.resolve();
    await gate.promise;
  });

  const releasing = release();
  await started.promise;
  assert.equal(registry.hasActiveResources(), true);

  gate.resolve();
  await releasing;
  assert.equal(registry.hasActiveResources(), false);
});

test("does not repeat cleanup for repeated release", async () => {
  const registry = createResourceRegistry();
  let cleanups = 0;
  const release = registry.retain(() => {
    cleanups += 1;
  });

  const first = await release();
  const second = await release();
  assert.equal(cleanups, 1);
  assert.deepEqual(first, { status: "released" });
  assert.deepEqual(second, { status: "released" });
});

test("shares one cleanup outcome across concurrent release calls", async () => {
  const registry = createResourceRegistry();
  const gate = createDeferred();
  let cleanups = 0;
  const release = registry.retain(async () => {
    cleanups += 1;
    await gate.promise;
  });

  const first = release();
  const second = release();
  await Promise.resolve();
  assert.equal(cleanups, 1);

  gate.resolve();
  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  assert.equal(cleanups, 1);
  assert.deepEqual(firstOutcome, { status: "released" });
  assert.deepEqual(secondOutcome, { status: "released" });
});

test("runs cleanup once when release races with disposeAll", async () => {
  const registry = createResourceRegistry();
  const gate = createDeferred();
  let cleanups = 0;
  const release = registry.retain(async () => {
    cleanups += 1;
    await gate.promise;
  });

  const releasing = release();
  const disposing = registry.disposeAll();
  await Promise.resolve();
  assert.equal(cleanups, 1);

  gate.resolve();
  await Promise.all([releasing, disposing]);
  assert.equal(cleanups, 1);
  assert.equal(registry.hasActiveResources(), false);
});

test("does not repeat cleanup when release reenters synchronously", async () => {
  const registry = createResourceRegistry();
  let cleanups = 0;
  let release;
  release = registry.retain(() => {
    cleanups += 1;
    void release();
  });

  await release();
  assert.equal(cleanups, 1);
});

test("records a cleanup failure without rejecting release", async () => {
  const registry = createResourceRegistry();
  const error = new Error("cleanup-failed");
  const release = registry.retain(() => {
    throw error;
  });

  const outcome = await release();
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, error);
  assert.equal(registry.hasActiveResources(), false);
  assert.deepEqual(registry.getFailure(), { reason: error });
});

test("records an undefined cleanup failure", async () => {
  const registry = createResourceRegistry();
  const release = registry.retain(() => {
    throw undefined;
  });

  const outcome = await release();
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, undefined);
  assert.deepEqual(registry.getFailure(), { reason: undefined });
});

test("does not create an unhandled rejection when cleanup fails without a waiter", async () => {
  const registry = createResourceRegistry();
  const seen = [];
  const onUnhandled = (reason) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const asyncRelease = registry.retain(() =>
      Promise.reject(new Error("unobserved-cleanup")),
    );
    const syncRelease = registry.retain(() => {
      throw new Error("sync-unobserved");
    });
    void asyncRelease();
    void syncRelease();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(seen, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("notifies waiters of resource state changes", async () => {
  const registry = createResourceRegistry();
  const gate = createDeferred();

  const registered = registry.waitForChange();
  const release = registry.retain(async () => {
    await gate.promise;
  });
  await registered;

  const releasingStarted = registry.waitForChange();
  const releasing = release();
  await releasingStarted;
  assert.equal(registry.hasActiveResources(), true);

  const cleanupEnded = registry.waitForChange();
  gate.resolve();
  await releasing;
  await cleanupEnded;
  assert.equal(registry.hasActiveResources(), false);

  const admissionClosed = registry.waitForChange();
  registry.closeAdmission();
  await admissionClosed;
});

test("does not lose a resource change that happens before waitForChange", async () => {
  const registry = createResourceRegistry();
  registry.retain(() => {});
  await registry.waitForChange();
  assert.equal(registry.hasActiveResources(), true);
});

test("closes admission repeatedly without cleaning resources", async () => {
  const registry = createResourceRegistry();
  let cleaned = false;
  const release = registry.retain(() => {
    cleaned = true;
  });

  registry.closeAdmission();
  registry.closeAdmission();
  assert.equal(cleaned, false);
  assert.equal(registry.hasActiveResources(), true);

  await release();
  assert.equal(cleaned, true);
});

test("rejects retain after admission is closed", () => {
  const registry = createResourceRegistry();
  registry.closeAdmission();
  assert.throws(() => registry.retain(() => {}));
  assert.equal(registry.hasActiveResources(), false);
});

test("disposeAll cleans every resource", async () => {
  const registry = createResourceRegistry();
  const cleaned = [];
  registry.retain(() => {
    cleaned.push("first");
  });
  registry.retain(() => {
    cleaned.push("second");
  });

  await registry.disposeAll();
  assert.deepEqual(cleaned, ["first", "second"]);
  assert.equal(registry.hasActiveResources(), false);
  assert.throws(() => registry.retain(() => {}));
});

test("continues remaining cleanups after one cleanup fails", async () => {
  const registry = createResourceRegistry();
  const cleaned = [];
  registry.retain(() => {
    cleaned.push("first");
    throw new Error("first-failed");
  });
  registry.retain(() => {
    cleaned.push("second");
  });

  await registry.disposeAll();
  assert.deepEqual(cleaned, ["first", "second"]);
  assert.equal(registry.getFailure()?.reason.message, "first-failed");
});

test("starts resource cleanups concurrently during disposeAll", async () => {
  const registry = createResourceRegistry();
  const firstStarted = createDeferred();
  const secondStarted = createDeferred();
  const firstGate = createDeferred();
  const secondGate = createDeferred();

  registry.retain(async () => {
    firstStarted.resolve();
    await firstGate.promise;
  });
  registry.retain(async () => {
    secondStarted.resolve();
    await secondGate.promise;
  });

  const disposing = registry.disposeAll();
  await Promise.all([firstStarted.promise, secondStarted.promise]);
  assert.equal(registry.hasActiveResources(), true);

  firstGate.resolve();
  secondGate.resolve();
  await disposing;
  assert.equal(registry.hasActiveResources(), false);
});

test("does not repeat cleanup for repeated or concurrent disposeAll", async () => {
  const registry = createResourceRegistry();
  let cleanups = 0;
  registry.retain(() => {
    cleanups += 1;
  });

  await Promise.all([registry.disposeAll(), registry.disposeAll()]);
  await registry.disposeAll();
  assert.equal(cleanups, 1);
});

test("does not reject disposeAll when a cleanup fails", async () => {
  const registry = createResourceRegistry();
  registry.retain(() => {
    throw new Error("dispose-failed");
  });

  await registry.disposeAll();
  assert.equal(registry.getFailure()?.reason.message, "dispose-failed");
});

test("returns the first cleanup failure in registration order", async () => {
  const registry = createResourceRegistry();
  const firstError = new Error("first");
  const secondError = new Error("second");
  const firstGate = createDeferred();

  const first = registry.retain(async () => {
    await firstGate.promise;
    throw firstError;
  });
  const second = registry.retain(() => {
    throw secondError;
  });

  const secondOutcome = second();
  await Promise.resolve();
  assert.equal((await secondOutcome).error, secondError);
  assert.equal(registry.getFailure()?.reason, secondError);

  firstGate.resolve();
  await first();
  assert.equal(registry.getFailure()?.reason, firstError);
});

test("does not let callers mutate a release outcome", async () => {
  const registry = createResourceRegistry();
  const error = { message: "cleanup-failed" };
  const release = registry.retain(() => {
    throw error;
  });

  const outcome = await release();
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, error);
  assert.throws(() => {
    outcome.status = "released";
  });
  assert.throws(() => {
    outcome.error = new Error("replaced");
  });
  error.message = "mutated-reason";
  assert.equal(outcome.error, error);
  assert.deepEqual(registry.getFailure(), { reason: error });
  assert.equal(registry.getFailure()?.reason.message, "mutated-reason");
});

test("returns a consistent outcome across repeated releases", async () => {
  const registry = createResourceRegistry();
  const error = new Error("repeat-failure");
  let cleanups = 0;
  const release = registry.retain(() => {
    cleanups += 1;
    throw error;
  });

  const first = await release();
  const second = await release();
  assert.equal(cleanups, 1);
  assert.equal(first.status, "failed");
  assert.equal(second.status, "failed");
  assert.equal(first.error, error);
  assert.equal(second.error, error);
  assert.deepEqual(registry.getFailure(), { reason: error });
});

test("distinguishes no cleanup failure from an undefined failure reason", async () => {
  const registry = createResourceRegistry();
  assert.equal(registry.getFailure(), undefined);

  const release = registry.retain(() => {
    throw undefined;
  });
  await release();
  assert.notEqual(registry.getFailure(), undefined);
  assert.equal(registry.getFailure()?.reason, undefined);
});
