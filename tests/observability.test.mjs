import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildWorkflow, runWorkflow, CancellationError } from "orcell";
import { getSignal } from "orcell/runtime";

async function fixture(t, xml) {
  const dir = await mkdtemp(join(tmpdir(), "orcell-events-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "workflow.xml");
  if (xml) await writeFile(source, `<workflow>${xml}</workflow>`);
  const artifact = await buildWorkflow(xml ? source : "examples/parallel/workflow.xml", dir);
  const logPath = join(dir, "events.jsonl");
  const read = async () => (await readFile(logPath, "utf8")).trim().split("\n").map(JSON.parse);
  return { dir, entry: artifact.entryPath, logPath, read };
}

test("correlates parallel scopes, keeps each run ordered and appends JSONL", async (t) => {
  const { entry, logPath, read } = await fixture(t);
  const batches = [[], []];
  await Promise.all(batches.map(events => runWorkflow(entry, {}, {
    logPath, onEvent: event => events.push(event),
  })));
  const lines = await read();
  assert.notEqual(batches[0][0].runId, batches[1][0].runId);
  for (const events of batches) {
    assert.deepEqual(lines.filter(e => e.runId === events[0].runId), events);
    assert.equal(events[0].type, "workflow.started");
    assert.equal(events.at(-1).type, "workflow.completed");
    for (const [index, event] of events.entries()) {
      assert.equal(event.sequence, index + 1);
      assert.ok(Number.isFinite(Date.parse(event.timestamp)));
      assert.ok(!("input" in event || "output" in event));
    }
    const starts = events.filter(e => e.type === "task.started");
    assert.equal(starts.length, 5);
    const scopes = starts.filter(e => e.nodeKind === "scope");
    assert.equal(scopes.length, 2);
    for (const scope of scopes) {
      assert.equal(scope.mode, "explicit");
      assert.equal(scope.parentTaskId, starts[0].taskId);
      const children = starts.filter(e => e.parentTaskId === scope.taskId);
      assert.deepEqual(children.map(e => e.nodeId), ["compute"]);
    }
    for (const start of starts) {
      const ends = events.filter(e => e.taskId === start.taskId && e.type === "task.completed");
      assert.equal(ends.length, 1);
      assert.ok(ends[0].durationMs >= 0);
    }
  }
});

test("logs evaluated values only by opt-in and isolates subscriber mutations", async (t) => {
  const { entry, logPath, read } = await fixture(t);
  const binding = [];
  const result = await runWorkflow(entry, { left: 6 }, {
    includeValues: true, logPath,
    onEvent(event) {
      try { binding.push(getSignal()); } catch { /* outside the task */ }
      if (event.input) event.input.left = -1;
      if (event.output?.left) event.output.left = -1;
    },
  });
  assert.deepEqual(binding, []);
  assert.equal(result.left, 60);
  const events = await read();
  assert.deepEqual(events.find(e => e.type === "workflow.input").input, { left: 6, right: 3 });
  assert.equal(events.filter(e => e.type === "task.input").length, 5);
  assert.deepEqual(events.at(-1).output, { left: 60, right: 30 });
});

test("preserves failure and flushes events despite throwing and rejecting subscribers", async (t) => {
  const { entry, logPath, read } = await fixture(t,
    '<step>export default () => { throw new Error("broken"); }</step>');
  const errors = [];
  await assert.rejects(runWorkflow(entry, {}, {
    logPath,
    onEvent(e) {
      if (e.type === "task.failed") return Promise.reject(new Error("async"));
      throw new Error("sync");
    },
    onLogError: e => errors.push(e.message),
  }), /broken/);
  const events = await read();
  assert.deepEqual(events.map(e => e.type), [
    "workflow.started", "workflow.definition", "container.started",
    "task.started", "task.failed", "container.draining", "container.failed", "workflow.failed",
  ]);
  assert.equal(events.at(-1).error, "broken");
  assert.ok(errors.includes("sync") && errors.includes("async"));
});

test("reports log I/O errors separately from workflow success", async (t) => {
  const { entry, dir } = await fixture(t);
  const errors = [];
  const result = await runWorkflow(entry, {}, {
    logPath: join(dir, "missing", "events.jsonl"),
    onLogError: e => errors.push(e.code),
  });
  assert.equal(result.left, 20);
  assert.deepEqual(errors, ["ENOENT"]);
});

test("records actual cancellation after drain", async (t) => {
  const { entry, logPath, read } = await fixture(t, `<step><![CDATA[
    import { getSignal } from "orcell/runtime";
    export default () => new Promise((_, reject) => {
      const signal = getSignal();
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  ]]></step>`);
  const controller = new AbortController();
  await assert.rejects(runWorkflow(entry, {}, {
    signal: controller.signal, logPath,
    onEvent(e) {
      if (e.type === "task.started") controller.abort();
    },
  }), CancellationError);
  assert.deepEqual((await read()).map(e => e.type), [
    "workflow.started", "workflow.definition", "container.started", "task.started",
    "container.draining", "task.cancelled", "container.cancelled", "workflow.cancelled",
  ]);
});

test("keeps terminal metadata for non-JSON values and delivers intact snapshots", async (t) => {
  const { entry, logPath, read } = await fixture(t, `
    <step id="value">export default () => 42n</step>
    <output><![CDATA[(() => { const x = {}; x.self = x; return x; })()]]></output>`);
  const events = [];
  const errors = [];
  const result = await runWorkflow(entry, {}, {
    logPath, includeValues: true,
    onEvent: event => events.push(event),
    onLogError: error => errors.push(error),
  });
  assert.equal(result.self, result);
  assert.equal(events.find(e => e.type === "task.completed").output, 42n);
  const output = events.at(-1).output;
  assert.equal(output.self, output);
  assert.notEqual(output, result);
  const lines = await read();
  assert.equal(errors.length, 2);
  assert.deepEqual(lines.map(e => e.type), events.map(e => e.type));
  assert.equal(lines.at(-1).valuesOmitted, true);
});

test("records failures before the entry can load", async (t) => {
  const { dir, logPath, read } = await fixture(t);
  await assert.rejects(runWorkflow(join(dir, "missing.mjs"), {}, { logPath }),
    { code: "ERR_MODULE_NOT_FOUND" });
  assert.deepEqual((await read()).map(e => e.type), ["workflow.started", "workflow.failed"]);
});

test("records an unawaited explicit failure before the workflow fails", async (t) => {
  const { entry, logPath, read } = await fixture(t, `
    <step id="start"><![CDATA[
      import { invoke, unschedule } from "orcell/runtime";
      export default () => {
        unschedule("worker");
        invoke("worker");
      };
    ]]></step>
    <step id="worker">export default () => { throw new Error("background"); }</step>`);
  await assert.rejects(runWorkflow(entry, {}, { logPath }), /background/);
  const events = await read();
  const failed = events.filter(e => e.type === "task.failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].nodeId, "worker");
  assert.equal(failed[0].mode, "explicit");
  assert.equal(events.at(-1).type, "workflow.failed");
});

test("pre-aborted execution closes the root without starting tasks", async (t) => {
  const { entry, logPath, read } = await fixture(t);
  await assert.rejects(runWorkflow(entry, {}, {
    signal: AbortSignal.abort("before start"), logPath,
  }), CancellationError);
  assert.equal((await read()).at(-1).reason, "before start");
  assert.deepEqual((await read()).map(e => e.type), [
    "workflow.started", "workflow.definition", "container.started",
    "container.draining", "container.cancelled", "workflow.cancelled",
  ]);
});

test("captures only the opted-in run's node console calls, including bound callbacks", async (t) => {
  const { entry, logPath, read } = await fixture(t, `
    <input name="label"/>
    <step id="print"><input name="label">input.label</input><![CDATA[
      import { bindCallback, retain } from "orcell/runtime";
      export default function ({label}) {
        console.log("hello %s", label);
        console.info("info");
        console.debug("debug");
        const release = retain(() => console.warn("cleanup"));
        setImmediate(bindCallback(() => {
          console.error("callback", label);
          release();
        }));
        return 42;
      }
    ]]></step>
    <output>nodes.print</output>`);
  const original = console.log;
  const silent = [];
  const result = await Promise.all([
    runWorkflow(entry, {label: "one"}, { logPath, captureConsole: true }),
    runWorkflow(entry, {label: "two"}, { onEvent: e => silent.push(e) }),
  ]);
  assert.deepEqual(result, [42, 42]);
  assert.equal(console.log, original);
  const events = await read();
  const logs = events.filter(e => e.level);
  assert.deepEqual(logs.map(e => [e.type, e.level, e.text]), [
    ["stdout", "log", "hello one"], ["stdout", "info", "info"],
    ["stdout", "debug", "debug"], ["stderr", "error", "callback one"],
    ["stderr", "warn", "cleanup"],
  ]);
  assert.equal(silent.some(e => e.level), false);
  const task = events.find(e => e.type === "task.started");
  assert.ok(logs.every(e => e.nodeId === "print" && e.taskId === task.taskId));
  assert.deepEqual(events.filter(e => e.type.startsWith("resource.")).map(e => e.type),
    ["resource.retained", "resource.releasing", "resource.released"]);
});

test("links scope output failures to the parent task and instance", async (t) => {
  const { entry, logPath, read } = await fixture(t,
    '<scope id="child"><output>Promise.reject(new Error("bad output"))</output></scope>');
  await assert.rejects(runWorkflow(entry, {}, { logPath }), /bad output/);
  const events = await read();
  const [root, child] = events.filter(e => e.type === "container.started");
  assert.equal(child.parentInstanceId, root.instanceId);
  assert.equal(child.taskId, events.find(e => e.type === "task.started").taskId);
  const failed = events.find(e => e.type === "output.failed");
  assert.equal(failed.instanceId, child.instanceId);
  assert.equal(failed.error, "bad output");
  assert.equal(events.filter(e => e.type === "container.failed").length, 2);
});

test("projects live and replayed nodes including unexecuted nodes, bounded history and mixed runs", async (t) => {
  const { RunStateProjector, replayRunEvents } = await import("orcell/events");
  const { entry, logPath, read } = await fixture(t, `
    <step id="first"><![CDATA[
      import { unschedule } from "orcell/runtime";
      export default () => unschedule("skip");
    ]]></step>
    <scope id="skip"><step>export default () => 1</step></scope>`);
  const live = new RunStateProjector({ limit: 3 });
  await runWorkflow(entry, {}, { logPath, onEvent: e => live.apply(e) });
  const snapshot = live.snapshot();
  assert.equal(snapshot.status, "completed");
  assert.match(snapshot.programIdentity, /^[0-9a-f]{64}$/);
  assert.deepEqual(snapshot.nodes.map(n => n.status), ["completed", "not-run", "not-run"]);
  assert.ok(snapshot.nodes.every(n => n.line > 0));
  assert.equal(snapshot.truncated, true);
  assert.deepEqual(await replayRunEvents(logPath, { limit: 3 }), snapshot);
  const events = await read();
  await runWorkflow(entry, {}, { logPath });
  await assert.rejects(replayRunEvents(logPath), /Mixed run IDs/);
  const selected = await replayRunEvents(logPath, { runId: snapshot.runId });
  assert.deepEqual(selected.history, events);
  await writeFile(logPath, JSON.stringify(events[0]) + '\n{"type":');
  assert.equal((await replayRunEvents(logPath)).status, "unknown");
  await writeFile(logPath, [events[0], events[2]].map(JSON.stringify).join("\n"));
  await assert.rejects(replayRunEvents(logPath), /sequence/);
});

test("awaits isolated subscribers and reports sink failures without replacing success", async (t) => {
  const { EventPublisher } = await import("orcell/events");
  const { entry } = await fixture(t);
  const hub = new EventPublisher();
  const seen = [];
  const errors = [];
  const unsubscribe = hub.subscribe(async e => {
    unsubscribe();
    e.type = "mutated";
    throw new Error("listener");
  });
  hub.subscribe(async e => { seen.push(e.type); });
  const result = await runWorkflow(entry, {}, {
    eventSink: {
      write: e => hub.write(e),
      flush: () => { seen.push("flush"); throw new Error("flush"); },
      close: () => { seen.push("close"); throw new Error("close"); },
    },
    onLogError: e => errors.push(e.message),
  });
  assert.equal(result.left, 20);
  assert.equal(seen[0], "workflow.started");
  assert.deepEqual(seen.slice(-3), ["workflow.completed", "flush", "close"]);
  assert.deepEqual(errors, ["Event subscriber failed", "flush", "close"]);
});
