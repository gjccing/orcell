import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildWorkflow, CancellationError, startWorkflow } from "orcell";

test("a workspace extension composes retry and timeout around a fresh scope", async t => {
  const dir = await mkdtemp(join(tmpdir(), "orcell-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = new URL("./fixtures/kernel-capabilities/", import.meta.url);
  const { entryPath } = await buildWorkflow(fileURLToPath(new URL("workflow.xml", fixture)), join(dir, "out"));
  const policy = await import(new URL("policy.mjs", fixture));
  for (const mode of ["success", "fail-first", "exhaust", "deadline", "slow-first", "cancel"]) {
    await t.test(mode, async t => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      policy.reset();
      const controller = new AbortController();
      const events = [];
      const run = startWorkflow(entryPath, { mode }, {
        signal: controller.signal, logPath: false, onEvent: event => events.push(event),
      });
      if (["cancel", "deadline", "slow-first"].includes(mode)) {
        await policy.ready.promise;
        if (mode === "cancel") controller.abort("external");
        else t.mock.timers.tick(1000);
      }
      const attempts = ["fail-first", "slow-first", "exhaust"].includes(mode) ? 2 : 1;
      if (mode === "cancel") {
        await assert.rejects(run.result, error => error instanceof CancellationError && error.reason === "external");
        assert.equal(run.getRunSnapshot().status, "cancelled");
      } else if (mode === "exhaust") {
        await assert.rejects(run.result, error => error === policy.failures[1]);
        assert.equal(run.getRunSnapshot().status, "failed");
      } else if (mode === "deadline") {
        await assert.rejects(run.result, { message: "deadline 1" });
      } else {
        assert.deepEqual(await run.result, { attempt: attempts });
      }
      t.mock.timers.tick(10_000);
      const order = [];
      for (let i = 1; i <= attempts; i++) {
        order.push("start " + i);
        if (i === 1 && ["slow-first", "deadline"].includes(mode)) order.push("timer 1");
        order.push("cleanup " + i, "released " + i);
      }
      assert.deepEqual(policy.history.filter(event => !event.startsWith("drained ")), order);
      for (let i = 1; i <= attempts; i++) {
        const drained = policy.history.indexOf("drained " + i);
        assert.ok(drained >= 0 && drained < policy.history.indexOf("released " + i));
      }
      const scopes = events.filter(e => e.type === "container.started");
      assert.equal(scopes.length, 2 + attempts);
      assert.equal(new Set(scopes.map(e => e.instanceId)).size, scopes.length);
      assert.equal(new Set(scopes.slice(2).map(e => e.taskId)).size, attempts);
    });
  }
  await t.test("concurrent runs of the same compiled policy", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    policy.reset();
    const modes = ["success", "fail-first", "fail-first", "success"];
    const results = await Promise.all(modes.map(mode => startWorkflow(entryPath, { mode }, { logPath: false }).result));
    assert.deepEqual(results.map(result => result.attempt), [1, 2, 2, 1]);
    t.mock.timers.tick(10_000);
    assert.ok(policy.history.every(event => !event.startsWith("timer ")));
  });
});
