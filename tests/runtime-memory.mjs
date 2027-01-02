// Run with node --expose-gc after building. Keep the same workload usable on
// the pre-releaseTask baseline. Heap and weak reachability are diagnostics.
import assert from "node:assert/strict";
import { WriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import * as runtime from "orcell/runtime";
import { createWorkflowInstance } from "../dist/kernel/container-instance.js";
import { startEntry } from "../dist/workflow-run.js";

async function heap() {
  await setImmediate();
  global.gc();
  return process.memoryUsage().heapUsed;
}

async function tasks(count, size, release) {
  const owner = createWorkflowInstance("tasks.xml");
  const result = { data: "x".repeat(size) };
  owner.registry.register({ key: "a", id: "a", kind: "step", execute: () => result });
  const active = owner.tasks.create("a", "explicit");
  active.start();
  const start = await heap();
  const time = performance.now();
  for (let i = 1; i <= count; i++) {
    const id = owner.scheduler.invoke("a", {});
    const copy = await owner.scheduler.wait(id);
    copy.data = "";
    assert.equal((await owner.scheduler.wait(id)).data.length, size);
    if (release) owner.scheduler.releaseTask(id);
    if (i % 1000 === 0) {
      await heap();
      assert.deepEqual(owner.tasks.listActive(), [active]);
      if (release) assert.deepEqual(owner.tasks.list(), [active]);
    }
  }
  const bytes = await heap() - start;
  const ms = Math.round(performance.now() - time);
  const records = owner.tasks.list().length;
  assert.equal(records, release ? 1 : count + 1);
  active.complete(null);
  console.log({ count, size, release, records, bytes, ms });
}

function cleanup(data) {
  return () => { data[0]++; };
}

async function resources() {
  const handles = [];
  const samples = [];
  const start = await heap();
  const owner = createWorkflowInstance("resources.xml");
  for (let i = 0; i < 10000; i++) {
    const data = Array(256).fill(i);
    if (i % 100 === 0) samples.push(new WeakRef(data));
    const release = owner.resources.retain(cleanup(data));
    handles.push(release);
    assert.equal(await release(), await release());
    assert.equal(data[0], i + 1);
    assert.equal(owner.resources.hasActiveResources(), false);
  }
  const bytes = await heap() - start;
  console.log({ handles: handles.length, bytes, cleanupSamplesHeld: samples.filter(r => r.deref()).length });
  assert.equal((await handles[0]()).status, "released");
}

async function deferredResources() {
  const owner = createWorkflowInstance("defer.xml");
  const handles = [];
  const samples = [];
  const start = await heap();
  owner.registry.register({ key: "setup", kind: "step", execute() {
    for (let i = 0; i < 10000; i++) {
      const data = Array(256).fill(i);
      if (i % 100 === 0) samples.push(new WeakRef(data));
      handles.push(runtime.defer(cleanup(data)));
    }
    assert.equal(owner.resources.hasActiveResources(), true);
    assert.equal(owner.resources.hasRetainedResources(), false);
  } });
  await owner.lifecycle.run();
  assert.equal(owner.resources.hasActiveResources(), false);
  const bytes = await heap() - start;
  console.log({ deferredHandles: handles.length, bytes, cleanupSamplesHeld: samples.filter(r => r.deref()).length });
  assert.equal((await handles[0]()).status, "released");
}

async function callback() {
  const owner = createWorkflowInstance("callback.xml");
  let late;
  owner.registry.register({ key: "setup", kind: "step", execute() {
    late = runtime.bindCallback(() => runtime.invoke("setup"));
  } });
  await owner.lifecycle.run();
  return { late, context: new WeakRef(owner.context) };
}

async function events() {
  const dir = await mkdtemp(join(tmpdir(), "orcell-events-"));
  const logPath = join(dir, "run.jsonl");
  let written = 0, peakLag = 0, peakBuffered = 0;
  const write = WriteStream.prototype.write;
  WriteStream.prototype.write = function (...args) {
    const ready = write.apply(this, args);
    if (this.path === logPath) peakBuffered = Math.max(peakBuffered, this.writableLength);
    return ready;
  };
  try {
    const time = performance.now();
    const handle = startEntry("events.xml", {}, {
      logPath, historyLimit: 4,
      onEvent(event) { peakLag = Math.max(peakLag, event.sequence - written); },
      eventSink: { async write(event) {
        await setImmediate();
        assert.equal(event.sequence, ++written);
      } },
    }, async (_, { trace }) => {
      const owner = createWorkflowInstance("events.xml", trace);
      owner.registry.register({ key: "driver", kind: "step", async execute() {
        runtime.unschedule("a");
        for (let i = 0; i < 5000; i++) {
          const id = runtime.invoke("a");
          await runtime.wait(id);
        }
      } });
      owner.registry.register({ key: "a", id: "a", kind: "step", execute: () => 1 });
      return owner.lifecycle.run();
    });
    await handle.result;
    const snapshot = handle.getRunSnapshot();
    assert.equal(snapshot.terminal.sequence, written);
    assert.equal(snapshot.history.length, 4);
    console.log({ written, peakLag, peakBuffered, ms: Math.round(performance.now() - time) });
  } finally {
    WriteStream.prototype.write = write;
    await rm(dir, { recursive: true, force: true });
  }
}

console.log(process.version);
const verify = process.argv.includes("--verify");
if (verify) assert.equal(typeof runtime.releaseTask, "function");
for (const release of verify ? [true] : [false, true]) {
  if (release && !runtime.releaseTask) continue;
  await tasks(20000, 8, release);
  await tasks(2000, 32768, release);
}
await resources();
if (runtime.defer) await deferredResources();
const { late, context } = await callback();
await heap();
console.log({ contextHeld: !!context.deref() });
assert.throws(late);
await events();
