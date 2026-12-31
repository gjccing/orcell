import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildWorkflow, CancellationError, startWorkflow } from "orcell";

test("long-running registries retain only live work after explicit release", () => {
  const script = fileURLToPath(new URL("./runtime-memory.mjs", import.meta.url));
  execFileSync(process.execPath, ["--expose-gc", script, "--verify"]);
});

test("repeated concurrent runs isolate nested scopes, timers, cleanup and cancellation", async t => {
  const dir = await mkdtemp(join(tmpdir(), "orcell-stability-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "workflow.xml");
  await writeFile(source, `<workflow>
    <input name="job"/>
    <step id="driver" src="./driver.mjs"><input name="job">input.job</input></step>
    <scope id="outer">
      <input name="job"/>
      <scope id="inner">
        <input name="job">input.job</input>
        <step id="tick" src="./tick.mjs"><input name="job">input.job</input></step>
        <output>nodes.tick</output>
      </scope>
      <output>nodes.inner</output>
    </scope>
    <output>nodes.driver</output>
  </workflow>`);
  await writeFile(join(dir, "driver.mjs"), `
    import { invoke, releaseTask, unschedule, wait } from "orcell/runtime";
    export default async ({ job }) => {
      unschedule("outer");
      let result;
      for (let i = 0; i < 100; i++) {
        const id = invoke("outer", { job: { ...job, i } });
        try {
          const [copy, value] = await Promise.all([wait(id), wait(id)]);
          copy.key = "changed";
          if (value.key !== job.key || value.i !== i) throw new Error("mixed result");
          result = value;
        } finally {
          releaseTask(id);
        }
      }
      return result;
    };
  `);
  await writeFile(join(dir, "tick.mjs"), `
    import { bindCallback, getSignal, retain } from "orcell/runtime";
    export let cleanups = 0;
    export default async ({ job }) => {
      const signal = getSignal();
      const release = retain(async () => {
        cleanups++;
        if (job.mode === "fail") throw new Error(job.key);
      });
      const same = await new Promise(resolve => setImmediate(bindCallback(() => {
        resolve(getSignal() === signal);
      })));
      if (!same) throw new Error("wrong binding");
      if (await release() !== await release()) throw new Error("changed cleanup outcome");
      return job;
    };
  `);
  const { entryPath } = await buildWorkflow(source, join(dir, "out"));
  const tickURL = pathToFileURL(join(dir, "tick.mjs")).href;
  const entry = await import(pathToFileURL(entryPath).href);
  const completed = [];
  for (let round = 0; round < 5; round++) {
    await Promise.all(["first", "second", "fail", "cancel"].map(async mode => {
      const job = { key: mode + round, mode };
      const controller = new AbortController();
      const handle = startWorkflow(entryPath, { job }, {
        signal: controller.signal, historyLimit: 2, logPath: false,
      });
      let releases = 0;
      const off = handle.subscribe(event => {
        if (event.type === "resource.retained" && mode === "cancel") controller.abort(job.key);
        if (event.type === "resource.released") releases++;
      });
      if (mode === "cancel") {
        await assert.rejects(handle.result, CancellationError);
        assert.equal(handle.getRunSnapshot().status, "cancelled");
        assert.equal(releases, 1);
      } else if (mode === "fail") {
        await assert.rejects(handle.result, { message: job.key });
        assert.equal(handle.getRunSnapshot().status, "failed");
      } else {
        const expected = { ...job, i: 99 };
        assert.deepEqual(await handle.result, expected);
        const snapshot = handle.getRunSnapshot();
        assert.equal(snapshot.totals.containers.completed, 201);
        assert.equal(snapshot.totals.tasks.completed, 301);
        assert.equal(snapshot.tasks.length, 2);
        assert.equal(snapshot.containers.length, 2);
        assert.equal(releases, 100);
        snapshot.history.length = 0;
        completed.push({ handle, expected });
      }
      off();
      assert.equal(getEventListeners(handle.signal, "abort").length, 0);
    }));
    assert.equal((await import(tickURL)).cleanups, (round + 1) * 202);
    assert.equal(await import(pathToFileURL(entryPath).href), entry);
  }
  for (const { handle, expected } of completed) {
    handle.abort("late");
    assert.equal(handle.signal.aborted, false);
    assert.deepEqual(await handle.result, expected);
    assert.equal(handle.getRunSnapshot().history.length, 2);
    assert.equal(handle.getRunSnapshot().terminal.type, "workflow.completed");
  }
});

test("cancelling under sink pressure settles pending work before the sink resumes", async () => {
  const { createWorkflowInstance } = await import("../dist/runtime/container-instance.js");
  const { startEntry } = await import("../dist/workflow-run.js");
  const { invoke, releaseTask, retain, unschedule, wait } = await import("orcell/runtime");
  const gate = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const controller = new AbortController();
  let written = 0;
  const handle = startEntry("pressure.xml", {}, {
    logPath: false, historyLimit: 2, signal: controller.signal,
    eventSink: { async write() { await gate.promise; written++; } },
    onEvent(event) { if (event.sequence === 64) ready.resolve(); },
  }, async (_, { trace, signal }) => {
    const owner = createWorkflowInstance("pressure.xml", trace);
    owner.registry.register({ key: "driver", kind: "step", async execute() {
      unschedule("work");
      retain(() => { cleanup.resolve(); });
      for (let i = 0; i < 1000; i++) {
        const id = invoke("work");
        try { await wait(id); } finally { releaseTask(id); }
      }
    } });
    owner.registry.register({ key: "work", id: "work", kind: "step", execute: () => 1 });
    return owner.lifecycle.run({ signal });
  });
  try {
    await ready.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(handle.getRunSnapshot().totals.tasks.completed < 100);
    controller.abort("stop");
    await cleanup.promise;
    await new Promise(resolve => setImmediate(resolve));
    const snapshot = handle.getRunSnapshot();
    assert.equal(written, 0);
    assert.equal(snapshot.totals.tasks.cancelled, 2);
    assert.equal(snapshot.terminal.type, "workflow.cancelled");
  } finally {
    gate.resolve();
  }
  await assert.rejects(handle.result, CancellationError);
  assert.equal(written, handle.getRunSnapshot().sequence);
});
