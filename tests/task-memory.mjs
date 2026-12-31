import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { createWorkflowInstance } from "../dist/runtime/container-instance.js";

const owner = createWorkflowInstance("memory.xml");
const { registry, tasks, scheduler } = owner;
registry.register({ key: "a", id: "a", kind: "step", execute: () => ({ n: 1 }) });

const active = tasks.create("a", "explicit");
active.start();
const failed = tasks.create("a", "explicit");
const error = new Error("failure");
failed.start();
failed.fail(error);
const cancelledId = tasks.create("a", "explicit").taskId;
tasks.get(cancelledId).requestCancellation("cancel");
const signalId = scheduler.invoke("a", {});
const heldSignal = tasks.get(signalId).signal;
await scheduler.wait(signalId);

const samples = [];
let first;
global.gc();
const start = process.memoryUsage().heapUsed;
for (let batch = 0; batch < 20; batch++) {
  for (let i = 0; i < 1000; i++) {
    const id = scheduler.invoke("a", {});
    first ??= id;
    if (i === 0) samples.push(new WeakRef(tasks.get(id)));
    await scheduler.wait(id);
  }
  await setImmediate();
  global.gc();
  assert.deepEqual(tasks.listActive(), [active]);
}
console.log("Retained heap bytes", process.memoryUsage().heapUsed - start);
assert.ok(samples.filter(ref => !ref.deref()).length >= 19);
assert.equal(tasks.get(signalId).signal, heldSignal);
assert.equal(tasks.get(failed.taskId), failed);
await assert.rejects(scheduler.wait(failed.taskId), e => e === error);
const cancelled = tasks.get(cancelledId);
assert.equal(cancelled.signal.aborted, true);
await assert.rejects(scheduler.wait(cancelledId), e => e === cancelled.signal.reason);
const copy = await scheduler.wait(first);
copy.n = 42;
await scheduler.cancel(first);
assert.deepEqual(await scheduler.wait(first), { n: 1 });
assert.equal(tasks.get(first).snapshot().result.n, 1);
assert.throws(() => tasks.get(first).start());
active.complete(null);
assert.equal(tasks.hasActiveTasks(), false);
