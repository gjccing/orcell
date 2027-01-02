import assert from "node:assert/strict";
import { test } from "node:test";
import * as runtime from "orcell/runtime";
import { CancellationError } from "../dist/kernel/cancellation.js";
import { createWorkflowInstance } from "../dist/kernel/container-instance.js";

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
