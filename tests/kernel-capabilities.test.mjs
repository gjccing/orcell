import assert from "node:assert/strict";
import { test } from "node:test";
import * as runtime from "orcell/runtime";
import { CancellationError } from "../dist/kernel/cancellation.js";
import { createScopeInstance, createWorkflowInstance } from "../dist/kernel/container-instance.js";

function step(owner, id, execute) {
  owner.registry.register({ key: id, id, kind: "step", execute });
}

test("catching a default-policy invocation cannot recover its owner", async () => {
  const owner = createWorkflowInstance("audit.xml");
  const error = new CancellationError("thrown by module");
  step(owner, "driver", async () => {
    runtime.unschedule("work");
    const id = runtime.invoke("work");
    await assert.rejects(runtime.wait(id), reason => reason === error);
    assert.equal(owner.tasks.get(id).getStatus(), "failed");
    await runtime.cancel(id, "too late");
    assert.equal(owner.tasks.get(id).getStatus(), "failed");
    assert.throws(() => runtime.invoke("work"), /running/);
    runtime.releaseTask(id);
  });
  step(owner, "work", () => { throw error; });
  await assert.rejects(owner.lifecycle.run(), reason => reason === error);
  assert.equal(owner.lifecycle.getStatus(), "failed");
});

test("wait can reject with the same object for a failed and a cancelled task", async () => {
  const owner = createWorkflowInstance("audit.xml");
  const error = new CancellationError("shared reason");
  step(owner, "work", () => { throw error; });
  const failed = owner.scheduler.invoke("work", {});
  const cancelled = owner.scheduler.invoke("work", {});
  await owner.scheduler.cancel(cancelled, error);
  for (const [id, status] of [[failed, "failed"], [cancelled, "cancelled"]]) {
    await assert.rejects(owner.scheduler.wait(id), reason => reason === error);
    assert.equal(owner.tasks.get(id).getStatus(), status);
  }
});

test("retain keeps an idle owner open until explicit release", async () => {
  const owner = createWorkflowInstance("audit.xml");
  let release;
  let cleaned = 0;
  step(owner, "acquire", () => { release = runtime.retain(() => { cleaned++; }); });
  const run = owner.lifecycle.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(owner.lifecycle.getStatus(), "running");
  assert.equal(cleaned, 0);
  await release();
  await run;
  assert.equal(cleaned, 1);
});

test("isolated failure leaves the owner open for recovery or explicit propagation", async () => {
  for (const propagate of [false, true]) {
    const owner = createWorkflowInstance("isolation.xml");
    const error = Error("attempt");
    const calls = [];
    step(owner, "driver", async () => {
      runtime.unschedule("work");
      const id = runtime.invoke("work", {}, { failure: "isolated" });
      try {
        await runtime.wait(id);
      } catch (reason) {
        assert.equal(reason, error);
        assert.equal(owner.lifecycle.getStatus(), "running");
        if (propagate) throw reason;
        return runtime.wait(runtime.invoke("work"));
      } finally {
        runtime.releaseTask(id);
      }
    });
    step(owner, "work", () => {
      calls.push(runtime.getSignal());
      if (calls.length === 1) throw error;
      return 42;
    });
    const result = owner.lifecycle.run({ resolveOutput: () => owner.context.snapshot().nodes.driver });
    if (propagate) await assert.rejects(result, reason => reason === error);
    else {
      assert.equal(await result, 42);
      assert.equal(new Set(calls).size, 2);
    }
  }
});

test("external shutdown cancels an isolated task and drains its owner", async () => {
  const owner = createWorkflowInstance("cancel-isolated.xml");
  const ready = Promise.withResolvers();
  const controller = new AbortController();
  step(owner, "driver", async () => {
    runtime.unschedule("work");
    const id = runtime.invoke("work", {}, { failure: "isolated" });
    await assert.rejects(runtime.wait(id), error => error.reason === "stop");
    runtime.releaseTask(id);
  });
  step(owner, "work", (_, signal) => new Promise(resolve => {
    signal.addEventListener("abort", resolve, { once: true });
    ready.resolve();
  }));
  const run = owner.lifecycle.run({ signal: controller.signal });
  await ready.promise;
  controller.abort("stop");
  await assert.rejects(run, error => error.reason === "stop");
  assert.equal(owner.lifecycle.getStatus(), "cancelled");
});

test("settle exposes the recorded terminal state, copies results and forgets released IDs", async () => {
  const owner = createWorkflowInstance("settle.xml");
  const shared = new CancellationError("reason");
  step(owner, "driver", async () => {
    for (const name of ["success", "failure"]) runtime.unschedule(name);
    const self = owner.tasks.listActive()[0].taskId;
    await assert.rejects(runtime.settle(self), /current task/);
    const failed = runtime.invoke("failure", {}, { failure: "isolated" });
    const id = runtime.invoke("success");
    const cancelled = runtime.invoke("success");
    const pending = runtime.settle(cancelled);
    await runtime.cancel(cancelled, shared);
    const first = await runtime.settle(failed);
    assert.equal(first.status, "failed");
    assert.equal(first.error, shared);
    await runtime.cancel(failed, shared);
    assert.deepEqual(await runtime.settle(failed), first);
    const a = await runtime.settle(id);
    a.result.value = 0;
    assert.deepEqual(await runtime.settle(id), { status: "completed", result: { value: 1 } });
    for (const task of [failed, id, cancelled]) {
      runtime.releaseTask(task);
      await assert.rejects(runtime.settle(task), /Unknown task id/);
    }
    const outcome = await pending;
    assert.equal(outcome.status, "cancelled");
    assert.equal(outcome.reason, shared);
  });
  step(owner, "failure", () => { throw shared; });
  step(owner, "success", () => ({ value: 1 }));
  await owner.lifecycle.run();
  assert.equal(owner.tasks.list().length, 1);
});

test("deferred cleanup drains once after output and cannot admit new work", async () => {
  const owner = createWorkflowInstance("defer.xml");
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let release;
  let calls = 0;
  step(owner, "register", () => {
    assert.throws(() => runtime.defer(1), /function/);
    const signal = runtime.getSignal();
    release = runtime.defer(async () => {
      calls++;
      assert.equal(runtime.getSignal(), signal);
      assert.throws(() => runtime.defer(() => {}), /running/);
      entered.resolve();
      await gate.promise;
    });
  });
  const run = owner.lifecycle.run({ resolveOutput() {
    assert.equal(calls, 0);
    assert.equal(owner.resources.hasActiveResources(), true);
    return 10;
  } });
  await entered.promise;
  assert.equal(owner.lifecycle.getStatus(), "closing");
  const early = release();
  gate.resolve();
  assert.equal(await run, 10);
  assert.equal(await early, await release());
  assert.equal(calls, 1);
  assert.equal(owner.resources.hasActiveResources(), false);
});

test("deferred cleanup shares failure precedence on normal, failed and cancelled exits", async () => {
  for (const mode of ["success", "fail", "cancel"]) {
    const owner = createWorkflowInstance("precedence.xml");
    const cleanup = Error("dispose");
    const execution = Error("work");
    const controller = new AbortController();
    let calls = 0;
    step(owner, "acquire", () => {
      runtime.defer(() => { calls++; throw cleanup; });
      if (mode === "fail") throw execution;
      if (mode === "cancel") controller.abort("external");
    });
    await assert.rejects(owner.lifecycle.run({ signal: controller.signal }),
      error => error === (mode === "fail" ? execution : cleanup));
    assert.equal(calls, 1);
    assert.equal(owner.resources.hasActiveResources(), false);
  }
});

test("scope settlement bounds acquire, release and fallback across setup failure", async () => {
  const owner = createWorkflowInstance("finally.xml");
  const events = [];
  const error = Error("setup failed");
  step(owner, "driver", async () => {
    runtime.unschedule("operation");
    const id = runtime.invoke("operation", {}, { failure: "isolated" });
    try {
      return await runtime.wait(id);
    } catch (reason) {
      assert.equal(reason, error);
      events.push("fallback");
      return 42;
    } finally {
      runtime.releaseTask(id);
      events.push("finally");
    }
  });
  owner.registry.register({ key: "operation", id: "operation", kind: "scope", execute(_, signal) {
    const child = createScopeInstance(owner, "operation");
    step(child, "setup", () => {
      events.push("acquire");
      runtime.defer(async () => {
        await new Promise(resolve => setImmediate(resolve));
        events.push("release");
      });
      throw error;
    });
    step(child, "later", () => events.push("later"));
    return child.lifecycle.run({ signal });
  } });
  assert.equal(await owner.lifecycle.run({ resolveOutput: () => owner.context.snapshot().nodes.driver }), 42);
  assert.deepEqual(events, ["acquire", "release", "fallback", "finally"]);
});

test("isolated module failure leaves cleanup with the enclosing container", async () => {
  const owner = createWorkflowInstance("step-resource.xml");
  let closed = false;
  step(owner, "driver", async () => {
    runtime.unschedule("work");
    const id = runtime.invoke("work", {}, { failure: "isolated" });
    assert.equal((await runtime.settle(id)).status, "failed");
    runtime.releaseTask(id);
    assert.equal(closed, false);
  });
  step(owner, "work", () => {
    runtime.defer(() => { closed = true; });
    throw Error("work");
  });
  await owner.lifecycle.run();
  assert.equal(closed, true);
});

test("conditional background calls race, cancel one loser and publish only the default result", async () => {
  const owner = createWorkflowInstance("race.xml");
  const gates = new Map(["slow", "fast", "other"].map(name => [name, Promise.withResolvers()]));
  const started = Promise.withResolvers();
  const calls = [];
  step(owner, "driver", async () => {
    const ids = new Map();
    for (const lane of ["slow", "skip", "fast", "other"]) {
      if (lane !== "skip") ids.set(lane, runtime.invoke("work", { lane }));
    }
    await started.promise;
    const race = Promise.race(["slow", "fast"].map(async name => [name, await runtime.wait(ids.get(name))]));
    gates.get("fast").resolve();
    const winner = await race;
    await runtime.cancel(ids.get("slow"), "lost race");
    assert.equal((await runtime.settle(ids.get("slow"))).reason.reason, "lost race");
    gates.get("other").resolve();
    const results = [winner, await runtime.wait(ids.get("other"))];
    for (const id of ids.values()) runtime.releaseTask(id);
    assert.deepEqual(Object.keys(owner.context.snapshot().nodes), []);
    return results;
  });
  step(owner, "work", async ({ lane = "default" }, signal) => {
    calls.push(lane);
    if (lane !== "default") {
      if (calls.length === 3) started.resolve();
      const gate = gates.get(lane);
      signal.addEventListener("abort", gate.resolve, { once: true });
      try { await gate.promise; } finally { signal.removeEventListener("abort", gate.resolve); }
    }
    return lane;
  });
  await owner.lifecycle.run();
  assert.deepEqual(calls, ["slow", "fast", "other", "default"]);
  assert.deepEqual({ ...owner.context.snapshot().nodes }, { driver: [["fast", "fast"], "other"], work: "default" });
  assert.equal(owner.tasks.list().length, 2);
});

test("cancelling with the same error during scope disposal preserves its confirmed failure", async () => {
  const owner = createWorkflowInstance("scope-race.xml");
  const error = new CancellationError("module failure");
  const disposing = Promise.withResolvers();
  const disposed = Promise.withResolvers();
  step(owner, "driver", async () => {
    runtime.unschedule("child");
    const id = runtime.invoke("child", {}, { failure: "isolated" });
    await disposing.promise;
    const stopped = runtime.cancel(id, error);
    disposed.resolve();
    await stopped;
    const outcome = await runtime.settle(id);
    runtime.releaseTask(id);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error, error);
  });
  owner.registry.register({ key: "child", id: "child", kind: "scope", execute(_, signal) {
    const child = createScopeInstance(owner, "child");
    step(child, "work", () => {
      runtime.defer(() => { disposing.resolve(); return disposed.promise; });
      throw error;
    });
    return child.lifecycle.run({ signal });
  } });
  await owner.lifecycle.run();
});
