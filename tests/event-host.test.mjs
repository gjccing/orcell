import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { replayRunEvents } from "orcell/events";
import { buildWorkflow, CancellationError, startWorkflow } from "orcell";

async function service(t, kind, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "orcell-events-"));
  let shutdown;
  t.after(async () => {
    try { await shutdown?.(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  await cp(new URL("./fixtures/event-host/", import.meta.url), directory, { recursive: true });
  const { state, scheduler } = await import(pathToFileURL(join(directory, "state.mjs")));
  const artifact = await buildWorkflow(join(directory, "workflow.xml"), directory);
  const handle = startWorkflow(artifact.entryPath, { kind, directory }, { logDirectory: directory, logPath: false, ...options });
  handle.result.catch(() => {});
  shutdown = async () => {
    handle.abort();
    state.gate.resolve();
    state.gateCleanup?.resolve();
    await handle.result.catch(() => {});
  };
  const ready = Promise.withResolvers();
  handle.subscribe(event => {
    if (event.type === "task.completed" && state.stop) ready.resolve();
  });
  await Promise.race([ready.promise, handle.result]);
  return { state, scheduler, directory, handle };
}

async function until(state, predicate) {
  const signal = AbortSignal.timeout(5000);
  while (!predicate()) await once(state, "change", { signal });
}

test("native timer repeats after setup, overlaps handlers, and stops explicitly", async t => {
  const { state, handle } = await service(t, "timer");
  await until(state, () => state.started.length >= 3);
  assert.equal(state.completed.length, 0);
  assert.deepEqual(state.started.slice(0, 3).map(e => e.sequence).sort(), [1, 2, 3]);
  await state.stop();
  state.gate.resolve();
  assert.equal(await handle.result, "timer");
  assert.equal(state.completed.length, state.started.length);
  assert.equal(state.cleanups, 1);
  assert.deepEqual(state.errors, []);
});

test("cancellation clears a live timer and cancels its active handler tasks", async t => {
  const { state, handle } = await service(t, "timer");
  await until(state, () => state.started.length >= 2);
  handle.abort("stop timer");
  await assert.rejects(handle.result, CancellationError);
  assert.equal(state.cleanups, 1);
  assert.equal(state.completed.length, 0);
  assert.ok(handle.getRunSnapshot().totals.tasks.cancelled >= 2);
});

test("controlled scheduler admits overlapping periods, releases results, and unsubscribes", async t => {
  const { state, scheduler, handle } = await service(t, "scheduler");
  for (let i = 0; i < 4; i++) scheduler.tick();
  await until(state, () => state.started.length === 4);
  assert.equal(state.completed.length, 0);
  state.gate.resolve();
  await until(state, () => state.completed.length === 4);
  await assert.rejects(state.waitLast(), /Unknown task id/);
  await state.stop();
  assert.equal(await handle.result, "scheduler");
  assert.equal(state.listenerCount("period"), 0);
  scheduler.tick();
  assert.equal(state.completed.length, 4);
  assert.deepEqual(state.errors, []);
});

test("native file watch delivers event data, closes and refuses invocation during shutdown", async t => {
  const { state, directory, handle } = await service(t, "watch");
  state.gate.resolve();
  await writeFile(join(directory, "watched.txt"), "one");
  await until(state, () => state.completed.length > 0);
  const event = state.completed[0];
  assert.equal(event.kind, "watch");
  assert.equal(event.filename, "watched.txt");
  assert.ok(["rename", "change"].includes(event.type));
  state.gateCleanup = Promise.withResolvers();
  handle.abort("stop watcher");
  await assert.rejects(state.dispatch(), /unless the owner is running/);
  state.gateCleanup.resolve();
  await assert.rejects(handle.result, CancellationError);
  assert.equal(state.cleanups, 1);
});

test("a sustained event service records child inputs, task outputs and resource disposal in one replay", async t => {
  const { state, handle, scheduler, directory } = await service(t, "scheduler", {
    historyLimit: 8, includeValues: true, logPath: undefined,
  });
  state.gate.resolve();
  const count = 160;
  for (let total = 8; total <= count; total += 8) {
    for (let i = 0; i < 8; i++) scheduler.tick();
    await until(state, () => state.completed.length === total);
    await assert.rejects(state.waitLast(), /Unknown task id/);
  }
  await state.stop();
  assert.equal(await handle.result, "scheduler");
  const live = handle.getRunSnapshot();
  assert.equal(live.tasks.length, 8);
  assert.deepEqual(await replayRunEvents(handle.logPath, { limit: 8 }), live);
  assert.equal((await readdir(directory)).filter(name => name.endsWith(".jsonl")).length, 1);
  const { history, tasks, containers, resources, nodes, terminal } = await replayRunEvents(handle.logPath);
  assert.ok(history.every((e, i) => e.runId === handle.runId && e.sequence === i + 1 && e.schemaVersion === 2));
  assert.deepEqual(resources.map(e => e.type), ["resource.retained", "resource.releasing", "resource.released"]);
  assert.equal(terminal.type, "workflow.completed");
  assert.equal(containers.length, count + 1);
  const calls = tasks.filter(task => task.mode === "explicit");
  assert.equal(new Set(calls.map(c => c.taskId)).size, count);
  assert.equal(new Set(calls.map(c => c.output.sequence)).size, count);
  const target = nodes.find(node => node.nodeId === "handler");
  for (const call of calls) {
    const child = containers.find(c => c.taskId === call.taskId);
    assert.equal(child.parentInstanceId, call.ownerInstanceId);
    assert.equal(child.definitionIdentity, target.childDefinitionIdentity);
    assert.equal(child.status, "completed");
    assert.deepEqual(child.input.event, call.output);
    assert.deepEqual(call.input.event, call.output);
  }
});

for (const kind of ["timer", "scheduler", "watch"]) {
  test(`${kind} handler failure stops the source and drains the child`, async t => {
    const { state, scheduler, handle, directory } = await service(t, kind);
    state.failTask = true;
    state.gate.resolve();
    if (kind === "watch") await writeFile(join(directory, "watched.txt"), "fail");
    if (kind === "scheduler") scheduler.tick();
    await assert.rejects(handle.result, /event handler failed/);
    const snapshot = handle.getRunSnapshot();
    assert.equal(snapshot.terminal.type, "workflow.failed");
    assert.equal(snapshot.resources.at(-1).type, "resource.released");
    assert.ok(snapshot.containers.every(c => c.status !== "running"));
    assert.ok(snapshot.tasks.every(task => task.status !== "running"));
    assert.equal(state.cleanups, 1);
  });

  test(`${kind} reports a cleanup failure after closing the host resource`, async t => {
    const { state, handle } = await service(t, kind);
    state.failCleanup = true;
    const outcome = await state.stop();
    assert.equal(outcome.status, "failed");
    await assert.rejects(handle.result, /event source cleanup failed/);
    const snapshot = handle.getRunSnapshot();
    assert.equal(snapshot.terminal.type, "workflow.failed");
    assert.equal(snapshot.resources.at(-1).type, "resource.failed");
    assert.equal(state.cleanups, 1);
    assert.equal(state.listenerCount("period"), 0);
  });
}
