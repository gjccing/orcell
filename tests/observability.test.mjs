import { pathToFileURL } from "node:url";
import { replayRunEvents } from "orcell/events";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { buildWorkflow, runWorkflow, startWorkflow, CancellationError } from "orcell";
import { getSignal } from "orcell/runtime";

async function fixture(t, xml, modules = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orcell-events-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "workflow.xml");
  for (const [name, code] of Object.entries(modules)) {
    await writeFile(join(dir, name), code);
  }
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
    '<step src="./broken.mjs"/>', { "broken.mjs": 'export default () => { throw new Error("broken"); }' });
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
  const { entry, logPath, read } = await fixture(t, `<step src="./fixture-28.mjs" />`, {
      "fixture-28.mjs": `import { getSignal } from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
    export default () => new Promise((_, reject) => {
      const signal = getSignal();
      signal.addEventListener("abort", () => reject(signal.reason));
    });`
    });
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
    <step id="value" src="./fixture-29.mjs" />
    <output><![CDATA[(() => { const x = {}; x.self = x; return x; })()]]></output>`, {
      "fixture-29.mjs": `export default () => 42n`
    });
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
    <step id="start" src="./fixture-30.mjs" />
    <step id="worker" src="./fixture-31.mjs" />`, {
      "fixture-30.mjs": `import { invoke, unschedule } from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
      export default () => {
        unschedule("worker");
        invoke("worker");
      };`,
      "fixture-31.mjs": `export default () => { throw new Error("background"); }`
    });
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
    <step id="print" src="./fixture-32.mjs">
          <input name="label">input.label</input>
        </step>
    <output>nodes.print</output>`, {
      "fixture-32.mjs": `import { bindCallback, retain } from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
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
      }`
    });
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

test("definition, live snapshot and replay identify Step exports and accept older v2 logs", async t => {
  const { entry, logPath, read } = await fixture(t, `
    <step id="first" src="./functions.mjs"/>
    <scope id="nested"><step id="second" src="./functions.mjs" export="double"/></scope>`, {
    "functions.mjs": "export default () => 1; export const double = () => 2;",
  });
  const handle = startWorkflow(entry, {}, { logPath });
  await handle.result;
  const events = await read();
  const definition = events.find(event => event.type === "workflow.definition");
  assert.equal(definition.schemaVersion, 2);
  const snapshot = handle.getRunSnapshot();
  for (const nodes of [definition.nodes, snapshot.nodes]) {
    assert.deepEqual(nodes.map(node => [node.nodeId, node.src, node.export]), [
      ["first", "./functions.mjs", "default"],
      ["nested", undefined, undefined],
      ["second", "./functions.mjs", "double"],
    ]);
  }
  assert.deepEqual(await replayRunEvents(logPath), snapshot);

  // Earlier v2 catalogs did not record which export was invoked.
  for (const node of definition.nodes) delete node.export;
  await writeFile(logPath, events.map(event => JSON.stringify(event)).join("\n") + "\n");
  const legacy = await replayRunEvents(logPath);
  assert.equal(legacy.status, "completed");
  assert.deepEqual(legacy.nodes, snapshot.nodes.map(({ export: name, ...node }) => node));
});

test("projects live and replayed nodes including unexecuted nodes, bounded history and mixed runs", async (t) => {
  const { RunStateProjector } = await import("orcell/events");
  const { entry, logPath, read } = await fixture(t, `
    <step id="first" src="./fixture-33.mjs" />
    <scope id="skip"><step src="./fixture-34.mjs" /></scope>`, {
      "fixture-33.mjs": `import { unschedule } from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
      export default () => unschedule("skip");`,
      "fixture-34.mjs": `export default () => 1`
    });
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

test("run handles create isolated files and preserve live/replay parity", async t => {
  const { entry, dir } = await fixture(t);
  const options = { logDirectory: join(dir, "nested", "history"), historyLimit: 2 };
  const handles = [startWorkflow(entry, {}, options), startWorkflow(entry, {}, options)];
  assert.notEqual(handles[0].runId, handles[1].runId);
  assert.notEqual(handles[0].logPath, handles[1].logPath);
  for (const handle of handles) {
    assert.equal(handle.getRunSnapshot().runId, handle.runId);
    assert.ok(handle.logPath.endsWith(handle.runId + ".jsonl"));
    assert.equal((await handle.result).left, 20);
    const snapshot = handle.getRunSnapshot();
    assert.deepEqual(await replayRunEvents(handle.logPath, { limit: 2 }), snapshot);
    assert.equal(snapshot.totals.tasks.started, 5);
    assert.equal(snapshot.totals.containers.completed, 3);
    assert.equal(snapshot.tasks.length, 2);
    assert.equal(snapshot.containers.length, 2);
    assert.ok(snapshot.containers.every(c => c.returned && c.outputStatus === "completed"));
  }
});

test("commit events identify named defaults and exclude explicit and anonymous results", async t => {
  const { entry } = await fixture(t, `
    <step id="caller" src="./fixture-35.mjs" />
    <step id="work" src="./fixture-36.mjs" />
    <step src="./fixture-37.mjs" />
    <output>nodes.work</output>`, {
      "fixture-35.mjs": `import { invoke, wait } from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
      export default () => wait(invoke("work"));`,
      "fixture-36.mjs": `export default () => 7`,
      "fixture-37.mjs": `export default () => 9`
    });
  const handle = startWorkflow(entry, {}, { logPath: false, includeValues: true });
  assert.equal(handle.logPath, undefined);
  assert.equal(await handle.result, 7);
  const { tasks, history } = handle.getRunSnapshot();
  assert.equal(tasks.length, 4);
  assert.equal(tasks.filter(task => task.committed).length, 2);
  const commits = history.filter(e => e.type === "context.node.committed");
  assert.deepEqual(commits.map(e => e.nodeId), ["caller", "work"]);
  for (const task of tasks) {
    assert.equal(task.committed, task.mode === "default" && !!task.nodeId);
    assert.equal(task.committed, commits.some(e => e.taskId === task.taskId));
  }
  const types = history.map(e => e.type);
  assert.ok(types.indexOf("output.completed") < types.indexOf("container.returned"));
  assert.ok(types.indexOf("container.returned") < types.indexOf("container.completed"));
});

test("parallel sibling cancellation cannot hide the original failure after eviction", async t => {
  const { entry } = await fixture(t, `
    <step id="start" src="./fixture-38.mjs" />
    <step id="work" src="./fixture-39.mjs">
          <input name="fail"/>
        </step>`, {
      "fixture-38.mjs": `import {invoke,unschedule} from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
      export default () => {
        unschedule("work");
        invoke("work", { fail: false });
        invoke("work", { fail: true });
      }`,
      "fixture-39.mjs": `import {getSignal} from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
      export default ({fail}) => {
        if (fail) throw new Error("root cause");
        const signal = getSignal();
        signal.throwIfAborted();
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)));
      }`
    });
  for (const historyLimit of [0, 1, 64]) {
    const handle = startWorkflow(entry, {}, { logPath: false, historyLimit });
    let failedId;
    handle.subscribe(e => { if (e.type === "task.failed") failedId = e.taskId; });
    await assert.rejects(handle.result, /root cause/);
    const snapshot = handle.getRunSnapshot();
    const worker = snapshot.nodes.find(n => n.nodeId === "work");
    assert.equal(worker.status, "failed");
    assert.equal(worker.firstError, "root cause");
    assert.ok(failedId);
    assert.equal(worker.failedTaskId, failedId);
    assert.equal(worker.started, 2);
    assert.equal(worker.active, 0);
    assert.equal(worker.failed, 1);
    assert.equal(worker.cancelled, 1);
    assert.equal(snapshot.tasks.length, Math.min(historyLimit, 3));
    assert.equal(snapshot.status, "failed");
  }
});

test("abort, subscription and active records work with zero history", async t => {
  const { entry } = await fixture(t, `
    <step id="hold" src="./fixture-40.mjs" />`, {
      "fixture-40.mjs": `import { retain } from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
      export default () => { retain(() => {}); };`
    });
  const handle = startWorkflow(entry, {}, { logPath: false, historyLimit: 0 });
  const seen = [];
  const unsubscribe = handle.subscribe(e => {
    seen.push(e.type);
    e.type = "changed";
    unsubscribe();
  });
  let live;
  handle.subscribe(e => {
    if (e.type === "task.started") live = handle.getRunSnapshot();
    if (e.type === "resource.retained") handle.abort("requested");
  });
  await assert.rejects(handle.result, CancellationError);
  assert.deepEqual(seen, ["workflow.started"]);
  assert.equal(handle.signal.reason, "requested");
  assert.equal(live.tasks[0].status, "running");
  assert.equal(live.containers[0].status, "running");
  const snapshot = handle.getRunSnapshot();
  assert.equal(snapshot.status, "cancelled");
  assert.deepEqual(snapshot.tasks, []);
  assert.deepEqual(snapshot.containers, []);
  assert.deepEqual(snapshot.history, []);
});

test("console floods cannot evict resource and task history", async t => {
  const { entry } = await fixture(t, `
    <step id="print" src="./fixture-41.mjs" />`, {
      "fixture-41.mjs": `import { retain } from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
      export default async () => {
        const release = retain(() => {});
        await release();
        for (let i = 0; i < 5; i++) console.log("event", i);
        return { n: 42 };
      }`
    });
  const handle = startWorkflow(entry, {}, {
    logPath: false, historyLimit: 2, captureConsole: true, includeValues: true,
  });
  await handle.result;
  const snapshot = handle.getRunSnapshot();
  assert.equal(snapshot.console.length, 2);
  assert.equal(snapshot.resources.at(-1).type, "resource.released");
  assert.equal(snapshot.tasks[0].output.n, 42);
  snapshot.tasks[0].output.n = 0;
  assert.equal(handle.getRunSnapshot().tasks[0].output.n, 42);
});

test("default handle path and external cancellation match replay", async t => {
  const { entry } = await fixture(t);
  const handle = startWorkflow(entry, {}, { signal: AbortSignal.abort("outside") });
  t.after(() => rm(handle.logPath, { force: true }));
  assert.equal(dirname(handle.logPath), resolve(".workflow"));
  await assert.rejects(handle.result, CancellationError);
  assert.equal(handle.signal.reason, "outside");
  assert.equal(handle.getRunSnapshot().terminal.reason, "outside");
  assert.deepEqual(await replayRunEvents(handle.logPath), handle.getRunSnapshot());
});

test("a failed auto log directory and throwing listeners leave live results intact", async t => {
  const { dir, entry } = await fixture(t);
  const file = join(dir, "blocked");
  await writeFile(file, "keep");
  const errors = [];
  const handle = startWorkflow(entry, {}, {
    logDirectory: file, onLogError: e => errors.push(e.message),
  });
  const off = handle.subscribe(() => {
    off();
    throw new Error("broken subscriber");
  });
  handle.subscribe(e => {
    if (e.type === "workflow.completed") handle.abort("too late");
  });
  assert.equal((await handle.result).left, 20);
  assert.equal(handle.signal.aborted, false);
  assert.equal(handle.getRunSnapshot().status, "completed");
  assert.equal(errors.length, 2);
  assert.ok(errors.includes("broken subscriber"));
  assert.equal(await readFile(file, "utf8"), "keep");
});

test("non-JSON input and output are marked across JSONL and replay without mutating live data", async t => {
  const { entry, logPath, read } = await fixture(t, `
    <input name="data"/>
    <step id="echo" src="./echo.mjs"><input name="data">input.data</input></step>
    <output>nodes.echo</output>`, { "echo.mjs": "export default ({data}) => data" });
  const shared = {};
  const cycle = {};
  cycle.self = cycle;
  for (const data of [9n, new Map([[1, 2]]), new Set([3]), new Date(123), undefined,
    NaN, Infinity, -Infinity, -0, cycle, [shared, shared], new Array(1), new Uint8Array(4)]) {
    await writeFile(logPath, "");
    const errors = [];
    const handle = startWorkflow(entry, { data }, {
      logPath, includeValues: true, onLogError: e => errors.push(e),
    });
    assert.deepEqual(await handle.result, data);
    assert.deepEqual(handle.getRunSnapshot().terminal.output, data);
    const events = await read();
    const omitted = events.filter(e => e.valuesOmitted);
    assert.equal(errors.length, 4);
    assert.deepEqual(omitted.map(e => e.type),
      ["workflow.input", "task.input", "task.completed", "workflow.completed"]);
    for (const event of omitted) {
      assert.ok(event.omissionReason);
      assert.ok(!("input" in event || "output" in event));
    }
    const replay = await replayRunEvents(logPath);
    assert.deepEqual(replay.history, events);
    assert.equal(replay.tasks[0].inputOmitted, omitted[1].omissionReason);
    assert.equal(replay.tasks[0].outputOmitted, omitted[2].omissionReason);
    assert.equal(replay.terminal.valuesOmitted, true);
  }
});

test("step identity follows the ESM cache even when disk contents change", async t => {
  const { createHash } = await import("node:crypto");
  const source = "export default () => 1";
  const { entry, dir, logPath } = await fixture(t,
    '<step id="a" src="./cached.mjs"/><output>nodes.a</output>', { "cached.mjs": source });
  const digest = createHash("sha256").update(source).digest("hex");
  for (let i = 0; i < 2; i++) {
    const handle = startWorkflow(entry, {}, { logPath });
    assert.equal(await handle.result, 1);
    const snapshot = handle.getRunSnapshot();
    assert.equal(snapshot.tasks[0].stepIdentity, digest);
    assert.deepEqual(await replayRunEvents(logPath, { runId: handle.runId }), snapshot);
    await writeFile(join(dir, "cached.mjs"), "export default () => 2");
  }
});

test("an already imported Step with unobserved source is explicitly unavailable", async t => {
  const { entry, dir } = await fixture(t, '<step src="./preloaded.mjs"/>',
    { "preloaded.mjs": "export default () => 1" });
  await import(pathToFileURL(join(dir, "preloaded.mjs")));
  const handle = startWorkflow(entry, {}, { logPath: false });
  await handle.result;
  assert.equal(handle.getRunSnapshot().tasks[0].stepIdentity, "unavailable");
});

test("slow serial writes preserve sequence, bounded history, flush and JSONL replay", async t => {
  const { entry, logPath } = await fixture(t, `
    <step id="driver" src="./driver.mjs"/>
    <step id="work" src="./work.mjs"/>
    <output>nodes.driver</output>`, {
    "driver.mjs": `import { invoke, wait, releaseTask, unschedule } from "orcell/runtime";
      export default async () => {
        unschedule("work");
        for (let i = 0; i < 2000; i++) {
          const id = invoke("work");
          await wait(id);
          releaseTask(id);
        }
        return 42;
      }`,
    "work.mjs": 'export default () => "x".repeat(1024);',
  });
  let written = 0, lag = 0;
  const errors = [], end = [];
  const handle = startWorkflow(entry, {}, {
    logPath, historyLimit: 3, includeValues: true,
    onEvent(e) { lag = Math.max(lag, e.sequence - written); },
    onLogError(error) { errors.push(error.message); },
    eventSink: {
      async write(e) {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(e.sequence, ++written);
        if (written === 120) throw new Error("one write failed");
        if (e.type === "workflow.completed") end.push(e.type);
      },
      flush() { end.push("flush"); },
      close() { end.push("close"); },
    },
  });
  assert.equal(await handle.result, 42);
  assert.deepEqual(errors, ["one write failed"]);
  assert.deepEqual(end, ["workflow.completed", "flush", "close"]);
  assert.ok(lag < 100, `peak backlog ${lag}`);
  const live = handle.getRunSnapshot();
  assert.equal(live.totals.tasks.completed, 2001);
  assert.equal(live.tasks.length, 3);
  assert.equal(live.history.length, 3);
  assert.equal(live.sequence, written);
  assert.deepEqual(await replayRunEvents(logPath, { limit: 3 }), live);
});

test("a blocked sink cannot prevent abort and resource disposal before final flush", async t => {
  const { entry } = await fixture(t, '<step src="./setup.mjs"/>', {
    "setup.mjs": `import { retain, getSignal } from "orcell/runtime";
      export default async () => {
        retain(() => {});
        for (let i = 0; i < 500 && !getSignal().aborted; i++) await retain(() => {})();
      }`,
  });
  const gate = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  let released = 0;
  const handle = startWorkflow(entry, {}, {
    logPath: false, historyLimit: 0,
    eventSink: { write: () => gate.promise },
    onEvent(e) {
      if (e.sequence === 64) ready.resolve();
      if (e.type === "resource.released") {
        released++;
        if (e.resourceId === 0) cleaned.resolve();
      }
    },
  });
  try {
    await ready.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(released > 0 && released < 500);
    handle.abort("stop");
    await cleaned.promise;
  } finally {
    gate.resolve();
  }
  await assert.rejects(handle.result, CancellationError);
  assert.equal(handle.getRunSnapshot().terminal.type, "workflow.cancelled");
});

test("JSONL open failure unblocks a producer already over the stream watermark", async t => {
  const { startEntry } = await import("../dist/workflow-run.js");
  const { createWorkflowInstance } = await import("../dist/runtime/container-instance.js");
  const { dir } = await fixture(t);
  const errors = [];
  const handle = startEntry("stream.xml", {}, {
    logPath: join(dir, "missing", "run.jsonl"), includeValues: true,
    onLogError: error => errors.push(error.code),
  }, async (_, { trace }) => {
    const owner = createWorkflowInstance("stream.xml", trace);
    trace.input(() => "x".repeat(1024 * 1024));
    owner.registry.register({ key: "work", kind: "step", execute: () => 1 });
    await Promise.resolve();
    return owner.lifecycle.run({ resolveOutput: () => 42 });
  });
  assert.equal(await handle.result, 42);
  assert.deepEqual(errors, ["ENOENT"]);
  assert.equal(handle.getRunSnapshot().totals.tasks.completed, 1);
});
