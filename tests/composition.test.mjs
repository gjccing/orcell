import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformWorkflow } from "../dist/language/transform.js";
import { parseXml } from "../dist/language/xml.js";
import { generateFunctionModules } from "../dist/compiler/steps/function-module-generator.js";
import { replayRunEvents } from "orcell/events";
import { buildWorkflow, CancellationError, runWorkflow, startWorkflow, validateWorkflow } from "orcell";

test("only explicit XML paths and file URLs are workflow sources", () => {
  const refs = ["./a.xml", "../b.xml", "/tmp/c.xml", "file:///tmp/d%2Exml?x"];
  const modules = ["a.xml", "pkg/x.xml", "node:path", "./x.ts", "./x.js"];
  const result = transformWorkflow(parseXml(`<workflow>
    <comment text="enabled">${refs.map(src => `<scope src="${src}"/>`).join("")}${modules.map(src => `<step src="${src}"/>`).join("")}</comment>
    <comment text="skip" disabled="true"><scope src="./missing.xml" export="x"/></comment>
  </workflow>`), "main.xml");
  assert.equal(result.ok, true);
  assert.deepEqual(result.model.children.slice(0, refs.length).map(n => n.source),
    refs.map(src => ({ kind: "workflow", src })));
  assert.deepEqual(generateFunctionModules(result.model).modules.map(m => m.src), modules);
  const invalid = transformWorkflow(parseXml('<workflow><scope src="./a.xml" export="default"/></workflow>'), "main.xml");
  assert.equal(invalid.issues[0].code, "unknown-attribute");
  for (const element of ['<step src="./a.xml"/>', '<scope src="pkg/a.xml"/>', '<scope src="./a.mjs"/>']) {
    const rejected = transformWorkflow(parseXml(`<workflow>${element}</workflow>`), "main.xml");
    assert.equal(rejected.issues[0].code, "invalid-workflow-reference");
  }
});

async function project(t, xml, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orcell compose-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "root.xml");
  await mkdir(join(dir, "sub"));
  for (const [name, content] of Object.entries({ "root.xml": xml, ...files })) {
    await writeFile(join(dir, name), content);
  }
  return { dir, source, build: () => buildWorkflow(source, join(dir, "out")) };
}

const parent = '<workflow>\n<scope><scope src="./sub/child.xml"/></scope></workflow>';
test("compile validates the enabled graph without evaluating code, including resource checks", async t => {
  const { dir, source, build } = await project(t, parent, {
    "sub/child.xml": `<workflow>
      <comment text="off" disabled="true"><scope src="../root.xml"/><scope src="./missing.xml"/></comment>
      <step src="./boom.mjs"/><output>await import("./missing.mjs")</output>
    </workflow>`,
    "sub/boom.mjs": 'throw Error("evaluated")',
  });
  await validateWorkflow(source, { resources: true });
  await rm(join(dir, "sub/boom.mjs"));
  await validateWorkflow(source);
  await build();
  await assert.rejects(validateWorkflow(source, { resources: true }), /root.xml:2:.*child.xml.*boom.mjs/s);
});

test("both validate and build diagnose nested read, parse, structure and expression errors", async t => {
  const { dir, source, build } = await project(t, parent);
  const child = join(dir, "sub/child.xml");
  for (const [xml, reason] of [
    [undefined, /ENOENT/], ["<workflow>", /child.xml:\d+:\d+/],
    ["<workflow><step/></workflow>", /child.xml:1:.*requires/],
    ["<workflow>\n<output>1 +</output></workflow>", /Invalid expression at 2:/],
  ]) {
    if (xml) await writeFile(child, xml);
    for (const check of [build, () => validateWorkflow(source)]) {
      await assert.rejects(check(), error => {
        assert.match(error.message, /root.xml:2:\d+ -> .*child.xml/);
        assert.match(error.message, reason);
        return true;
      });
    }
  }
  await rm(child);
  await mkdir(child);
  await assert.rejects(build(), /child.xml.*not a regular file/);
  assert.deepEqual((await readdir(dir)).sort(), ["root.xml", "sub"]);
});

test("active canonical paths reject cycles through aliases and symlinks", async t => {
  const { dir, source, build } = await project(t, parent, {
    "sub/child.xml": '<workflow><scope src="./../third.xml"/></workflow>',
  });
  await symlink(source, join(dir, "link.xml"));
  for (const target of ["./sub/../root.xml", "./link.xml", pathToFileURL(source).href]) {
    await writeFile(join(dir, "third.xml"), `<workflow><scope src="${target}"/></workflow>`);
    await assert.rejects(build(), /Circular workflow reference: .*root.xml -> .*child.xml -> .*third.xml -> .*root.xml/);
  }
});

test("moved artifacts reuse compiled children and preserve each XML module parent without XML at runtime", async t => {
  const { dir, source, build } = await project(t, "", {
    "sub/child #.xml": `<workflow>
      <step id="x" src="./x.mjs"/>
      <output>[nodes.x, (await import("./expr.mjs")).v]</output>
    </workflow>`,
    "x.mjs": 'export default () => "root"',
    "sub/x.mjs": 'export default () => "child"',
    "expr.mjs": 'export const v = "root expr"',
    "sub/expr.mjs": 'export const v = "expr"',
  });
  const path = join(dir, "sub/child #.xml");
  await symlink(path, join(dir, "alias.xml"));
  await writeFile(source, `<workflow>
    <step id="x" src="./x.mjs"/>
    <scope id="a" src="${path}"/>
    <scope id="b" src="${pathToFileURL(path)}"/>
    <scope id="c" src="./alias.xml"/>
    <scope id="d" src="./sub/child #.xml"/>
    <output>[nodes.x, nodes.a, nodes.b, nodes.c, nodes.d]</output>
  </workflow>`);
  const { directory } = await build();
  assert.deepEqual((await readdir(directory)).sort(), ["child-0.gen.mjs", "child-1.gen.mjs", "workflow.gen.mjs"]);
  const moved = join(dir, "new #artifact");
  await rename(directory, moved);
  await rm(source);
  await rm(path);
  const child = await readFile(join(moved, "child-0.gen.mjs"), "utf8");
  assert.doesNotMatch(child, /runCli|parseXml/);
  const entry = join(moved, "workflow.gen.mjs");
  const pair = ["child", "expr"];
  assert.deepEqual(await runWorkflow(entry), ["root", pair, pair, ["root", "root expr"], pair]);
});

test("three levels bind defaults locally and isolate overrides, same IDs and structured data", async t => {
  const { build } = await project(t, `<workflow>
    <input name="job"/><input name="secret">42</input>
    <scope id="x" src="./sub/child.xml"><input name="job">input.job</input></scope>
    <output>[nodes.x, input.job]</output>
  </workflow>`, {
    "sub/child.xml": `<workflow>
      <input name="job">await import("./must-not-run.mjs")</input>
      <input name="tag">input.job.tag + 1</input>
      <scope id="x" src="../leaf.xml">
        <input name="data">input.job</input>
        <input name="tag">input.tag</input>
      </scope>
      <output>[nodes.x, input.job, Object.hasOwn(input, "secret")]</output>
    </workflow>`,
    "leaf.xml": `<workflow>
      <input name="data"/><input name="tag"/>
      <step id="x" src="./mutate.mjs"><input name="data">input.data</input></step>
      <output>[nodes.x, input.tag, input.data]</output>
    </workflow>`,
    "mutate.mjs": "export default ({ data }) => { data.tag++; return data; }",
  });
  const { entryPath } = await build();
  const job = { tag: 7 };
  const result = await runWorkflow(entryPath, { job });
  assert.deepEqual(result, [[[{ tag: 8 }, 8, job], job, false], job]);
  result[0][1].tag = -1;
  assert.equal(result[1].tag, 7);
  assert.equal(job.tag, 7);
});

test("parallel calls and repeated runs keep explicit results separate from default results", async t => {
  const { build } = await project(t, `<workflow>
    <input name="n"/>
    <scope id="x" src="./child.xml"><input name="n">input.n</input></scope>
    <step id="calls" src="./driver.mjs"/>
    <output>[nodes.x, nodes.calls]</output>
  </workflow>`, {
    "child.xml": `<workflow><input name="n">99</input><step id="x" src="./echo.mjs">
      <input name="n">input.n</input></step><output>nodes.x</output></workflow>`,
    "echo.mjs": "export default async data => { await new Promise(setImmediate); return data; }",
    "driver.mjs": `
      import { invoke, wait, releaseTask } from "orcell/runtime";
      export default async () => Promise.all([0, undefined, 2].map(async n => {
        const id = invoke("x", { n });
        (await wait(id)).n = -1;
        const value = await wait(id);
        releaseTask(id);
        return value;
      }));`,
  });
  const { entryPath } = await build();
  await Promise.all([4, 5, 6].map(async n => {
    assert.deepEqual(await runWorkflow(entryPath, { n }), [{ n }, [{ n: 0 }, { n: undefined }, { n: 2 }]]);
  }));
});

test("child input binding rejects unknown and missing names and cannot use the parent runtime", async t => {
  const { build, dir } = await project(t, '<workflow><scope src="./child.xml"><input name="n">1</input></scope></workflow>');
  for (const [body, reason] of [
    ["", /Unknown|Unexpected|not declared/],
    ['<input name="n"/><input name="missing"/>', /Missing required input/],
    ['<input name="n"/><output>(await import("orcell/runtime")).getSignal()</output>', /Runtime context is not available/],
  ]) {
    await writeFile(join(dir, "child.xml"), `<workflow>${body}</workflow>`);
    await assert.rejects(runWorkflow((await build()).entryPath), reason);
  }
});

const blocking = `
  import { bindCallback, getSignal, retain } from "orcell/runtime";
  export const started = Promise.withResolvers();
  export const log = [];
  export let late;
  export default async () => {
    const signal = getSignal();
    late = bindCallback(() => retain(() => {}));
    retain(async () => {
      await new Promise(setImmediate);
      log.push(getSignal() === signal && signal.aborted ? "clean" : "wrong owner");
    });
    started.resolve();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    log.push("stopped");
    throw signal.reason;
  };`;

test("aborting the root drains active child work and cleanup before propagating cancellation", async t => {
  const { dir, build } = await project(t, parent, {
    "sub/child.xml": '<workflow><step src="./block.mjs"/></workflow>',
    "sub/block.mjs": blocking,
  });
  const { entryPath } = await build();
  const handle = startWorkflow(entryPath, {}, {
    logPath: false,
    onEvent(e) { if (e.type === "resource.retained") handle.abort("stop"); },
  });
  await assert.rejects(handle.result, e => e instanceof CancellationError && e.reason === "stop");
  const block = await import(pathToFileURL(join(dir, "sub/block.mjs")));
  assert.deepEqual(block.log, ["stopped", "clean"]);
  assert.throws(block.late, /unless the owner is running/);
  const snapshot = handle.getRunSnapshot();
  assert.equal(snapshot.status, "cancelled");
  assert.equal(snapshot.totals.containers.cancelled, 3);
  assert.equal(snapshot.totals.tasks.cancelled, 3);
});

test("explicit cancellation waits for child cleanup before release and leaves the root running", async t => {
  const { build } = await project(t, `<workflow>
    <step id="driver" src="./driver.mjs"/>
    <scope id="work" src="./sub/child.xml"/>
    <output>nodes.driver</output>
  </workflow>`, {
    "sub/child.xml": '<workflow><step src="./block.mjs"/></workflow>',
    "sub/block.mjs": blocking,
    "driver.mjs": `
      import assert from "node:assert/strict";
      import { cancel, invoke, releaseTask, unschedule, wait } from "orcell/runtime";
      import { started, log } from "./sub/block.mjs";
      export default async () => {
        unschedule("work");
        const id = invoke("work");
        await started.promise;
        const done = cancel(id, "skip");
        assert.throws(() => releaseTask(id), /active task/);
        await done;
        await assert.rejects(wait(id), e => e.reason === "skip");
        releaseTask(id);
        await assert.rejects(wait(id), /Unknown task id/);
        return log;
      };`,
  });
  const handle = startWorkflow((await build()).entryPath, {}, { logPath: false });
  assert.deepEqual(await handle.result, ["stopped", "clean"]);
  assert.equal(handle.getRunSnapshot().status, "completed");
  assert.equal(handle.getRunSnapshot().totals.containers.cancelled, 1);
});

test("child background and resource failures fail the calling task and root", async t => {
  for (const [code, reason, failedTasks] of [
    ['throw Error("background failed")', /background failed/, 3],
    ['await retain(async () => { throw Error("cleanup failed") })()', /cleanup failed/, 2],
  ]) {
    const { build } = await project(t, parent, {
      "sub/child.xml": '<workflow><step src="./start.mjs"/><step id="job" src="./job.mjs"/></workflow>',
      "sub/start.mjs": 'import { unschedule, invoke } from "orcell/runtime"; export default () => { unschedule("job"); invoke("job"); }',
      "sub/job.mjs": `import { retain } from "orcell/runtime"; export default async () => { await new Promise(setImmediate); ${code} }`,
    });
    const handle = startWorkflow((await build()).entryPath, {}, { logPath: false });
    await assert.rejects(handle.result, reason);
    const snapshot = handle.getRunSnapshot();
    assert.equal(snapshot.status, "failed");
    assert.equal(snapshot.totals.containers.failed, 3);
    // A failed cleanup cancels the releasing job and fails its containing workflow.
    assert.equal(snapshot.totals.tasks.failed, failedTasks);
    assert.equal(snapshot.totals.tasks.cancelled, 3 - failedTasks);
  }
});

test("one definition, ordered sink and replay preserve call sites, instances and distinct static keys", async t => {
  const { dir, source, build } = await project(t, `<workflow>
    <scope id="same" src="./sub/child.xml"/>
    <step id="driver" src="./driver.mjs"/>
    <scope id="again" src="./sub/child.xml"/>
    <output>nodes.same</output>
  </workflow>`, {
    "sub/child.xml": `<workflow>
      <scope id="same" src="../leaf.xml"/>
      <output>nodes.same</output>
    </workflow>`,
    "leaf.xml": '<workflow><step id="same" src="./leaf.mjs"/><output>nodes.same</output></workflow>',
    "leaf.mjs": "export default () => 10",
    "driver.mjs": `
      import { invoke, wait } from "orcell/runtime";
      export default () => Promise.all([wait(invoke("same")), wait(invoke("same"))]);`,
  });
  const { entryPath } = await build();
  const seen = [];
  let closes = 0;
  const handle = startWorkflow(entryPath, {}, {
    logDirectory: dir, includeValues: true, historyLimit: Infinity,
    eventSink: {
      async write(event) { await new Promise(setImmediate); seen.push(event.sequence); },
      close() { closes++; },
    },
  });
  assert.equal(await handle.result, 10);
  const snapshot = handle.getRunSnapshot();
  const { history, nodes, tasks, containers } = snapshot;
  assert.equal(history.filter(e => e.type === "workflow.started").length, 1);
  assert.equal(history.filter(e => e.type === "workflow.input").length, 1);
  assert.equal(history.filter(e => e.type === "workflow.definition").length, 1);
  assert.equal(history.filter(e => /^workflow\.(failed|cancelled|completed)$/.test(e.type)).length, 1);
  assert.equal(history.at(-1).type, "workflow.completed");
  assert.ok(history.every((e, i) => e.runId === handle.runId && e.sequence === i + 1 && e.schemaVersion === 2));
  assert.deepEqual(seen, history.map(e => e.sequence));
  assert.equal(closes, 1);
  assert.equal(snapshot.sourcePath, source);
  assert.equal(snapshot.definitionIdentity, snapshot.programIdentity);
  const same = nodes.filter(n => n.nodeId === "same");
  assert.equal(new Set(same.map(n => n.definitionIdentity)).size, 3);
  assert.equal(new Set(same.map(n => n.nodeKey)).size, 3);
  assert.equal(nodes.length, 5);
  assert.ok(nodes.every(n => n.line && n.column && n.sourcePath && !n.active));
  const root = same.find(n => n.sourcePath === source);
  assert.equal(root.definitionIdentity, snapshot.definitionIdentity);
  assert.equal(root.visits, 3);
  assert.equal(root.nodeKind, "scope");
  assert.equal(root.childSourcePath, join(dir, "sub/child.xml"));
  assert.equal(root.childDefinitionIdentity, nodes.find(n => n.nodeId === "again").childDefinitionIdentity);
  assert.equal(root.childDefinitionIdentity, same.find(n => n.sourcePath === root.childSourcePath).definitionIdentity);
  assert.ok(same.filter(n => n !== root).every(n => n.visits === 4));
  assert.equal(containers.length, 9);
  assert.equal(new Set(containers.map(c => c.instanceId)).size, 9);
  const calls = containers.filter(c => c.parentInstanceId);
  assert.equal(new Set(calls.map(c => c.taskId)).size, 8);
  for (const c of calls) {
    const task = tasks.find(task => task.taskId === c.taskId);
    const ref = nodes.find(n => n.nodeKey === task.nodeKey);
    assert.equal(c.parentInstanceId, task.ownerInstanceId);
    assert.equal(c.definitionIdentity, ref.childDefinitionIdentity);
    assert.equal(c.sourcePath, ref.childSourcePath);
    assert.ok(!Object.hasOwn(ref, "export"));
    assert.ok(!Object.hasOwn(task, "stepIdentity"));
  }
  assert.equal((await readdir(dir)).filter(f => f.endsWith(".jsonl")).length, 1);
  assert.deepEqual(await replayRunEvents(handle.logPath), snapshot);
  await writeFile(join(dir, "leaf.xml"), "<workflow><output>11</output></workflow>");
  const next = startWorkflow((await build()).entryPath, {}, { logPath: false });
  assert.equal(await next.result, 11);
  const after = next.getRunSnapshot();
  assert.equal(after.definitionIdentity, snapshot.definitionIdentity);
  const leafId = list => list.find(n => n.src === "../leaf.xml").childDefinitionIdentity;
  assert.notEqual(leafId(after.nodes), leafId(nodes));
});

test("CLI validation, exec, build and direct Node execution keep the child's host loader and one log", async t => {
  const { dir, source } = await project(t, `<workflow>
    <input name="order"/>
    <scope id="process" src="./sub/child.xml"><input name="order">input.order</input></scope>
    <output>nodes.process</output>
  </workflow>`, {
    "sub/child.xml": `<workflow>
      <input name="order"/>
      <step id="validate" src="pkg.xml"><input name="order">input.order</input></step>
      <output>nodes.validate</output>
    </workflow>`,
    "sub/check.mjs": 'export default ({order}) => order + "!"',
    "loader.mjs": `
      import { registerHooks } from "node:module";
      registerHooks({ resolve(specifier, context, next) {
        if (specifier !== "pkg.xml") return next(specifier, context);
        if (!context.parentURL.endsWith("/sub/child.xml")) throw Error("wrong XML parent");
        return next("./check.mjs", context);
      }});`,
  });
  const cli = fileURLToPath(new URL("../bin/orcell.mjs", import.meta.url));
  function node(...args) {
    const result = spawnSync(process.execPath, ["--import=./loader.mjs", ...args], {
      cwd: dir, encoding: "utf8", timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  node(cli, "validate", source, "--resources");
  assert.equal(JSON.parse(node(cli, "exec", source, "one")), "one!");
  const entry = node(cli, "build", source);
  await rm(source);
  await rm(join(dir, "sub/child.xml"));
  assert.equal(JSON.parse(node(entry, "--input", '{"order":"two"}')), "two!");
  assert.equal(JSON.parse(node(entry, "three")), "three!");
  const logs = (await readdir(join(dir, ".workflow"))).filter(f => f.endsWith(".jsonl"));
  assert.equal(logs.length, 3);
  for (const log of logs) {
    const snapshot = await replayRunEvents(join(dir, ".workflow", log));
    assert.equal(snapshot.status, "completed");
    assert.equal(snapshot.totals.containers.completed, 2);
  }
});

test("a child cannot wait, cancel or release a task from its caller", async t => {
  const { build } = await project(t, `<workflow>
    <step id="driver" src="./driver.mjs"/>
    <scope id="child" src="./child.xml"><input name="other"/></scope>
    <step id="other" src="./other.mjs"/>
    <output>nodes.driver</output>
  </workflow>`, {
    "driver.mjs": `
      import { invoke, unschedule, wait, releaseTask } from "orcell/runtime";
      export default async () => {
        unschedule("child");
        unschedule("other");
        const other = invoke("other");
        await wait(other);
        await wait(invoke("child", { other }));
        const value = await wait(other);
        releaseTask(other);
        return value;
      };`,
    "other.mjs": "export default () => 123",
    "child.xml": '<workflow><input name="other"/><step src="./check.mjs"><input name="id">input.other</input></step></workflow>',
    "check.mjs": `
      import assert from "node:assert/strict";
      import { wait, cancel, releaseTask } from "orcell/runtime";
      export default async ({ id }) => {
        await assert.rejects(wait(id), /Unknown task id/);
        await assert.rejects(cancel(id), /Unknown task id/);
        assert.throws(() => releaseTask(id), /Unknown task id/);
      };`,
  });
  assert.equal(await runWorkflow((await build()).entryPath), 123);
});

test("JavaScript runWorkflow inside an XML child keeps its own independent run", async t => {
  const { dir, build } = await project(t, `<workflow>
    <scope id="call" src="./child.xml"/><output>nodes.call</output>
  </workflow>`, {
    "child.xml": '<workflow><step id="js" src="./js.mjs"/><output>nodes.js</output></workflow>',
    "other.xml": "<workflow><output>7</output></workflow>",
  });
  const other = await buildWorkflow(join(dir, "other.xml"), dir);
  await writeFile(join(dir, "js.mjs"), `
    import { runWorkflow } from ${JSON.stringify(import.meta.resolve("orcell"))};
    export default async () => {
      const events = [];
      const value = await runWorkflow(${JSON.stringify(other.entryPath)}, {}, { onEvent: e => events.push(e) });
      return [value, events[0].runId, events.at(-1).type];
    };`);
  const handle = startWorkflow((await build()).entryPath, {}, { logPath: false });
  const [value, id, terminal] = await handle.result;
  assert.equal(value, 7);
  assert.notEqual(handle.runId, id);
  assert.equal(terminal, "workflow.completed");
  assert.equal(handle.getRunSnapshot().totals.containers.completed, 2);
});

test("repeated child calls drain resources under sink pressure with bounded history", async t => {
  const { build } = await project(t, `<workflow>
    <step src="./driver.mjs"/>
    <scope id="child" src="./child.xml"><input name="n"/></scope>
  </workflow>`, {
    "driver.mjs": `
      import { invoke, releaseTask, unschedule, wait } from "orcell/runtime";
      export default async () => {
        unschedule("child");
        for (let n = 0; n < 500; n++) {
          const id = invoke("child", { n });
          if (await wait(id) !== n) throw Error("mixed child results");
          releaseTask(id);
        }
      };`,
    "child.xml": `<workflow><input name="n"/><step src="./resource.mjs"/><output>input.n</output></workflow>`,
    "resource.mjs": `
      import { bindCallback, getSignal, retain } from "orcell/runtime";
      export default () => {
        const signal = getSignal();
        const release = retain(() => {
          if (getSignal() !== signal) throw Error("wrong cleanup owner");
        });
        setImmediate(bindCallback(release));
      };`,
  });
  let written = 0, releases = 0, lag = 0;
  const handle = startWorkflow((await build()).entryPath, {}, {
    logPath: false, historyLimit: 2,
    eventSink: { async write() { await new Promise(setImmediate); written++; } },
    onEvent(e) {
      lag = Math.max(lag, e.sequence - written);
      if (e.type === "resource.released") releases++;
    },
  });
  await handle.result;
  const snapshot = handle.getRunSnapshot();
  assert.equal(snapshot.sequence, written);
  assert.ok(lag < 128, `sink lag: ${lag}`);
  assert.equal(releases, 500);
  assert.equal(snapshot.totals.containers.completed, 501);
  assert.equal(snapshot.totals.tasks.completed, 1001);
  assert.equal(snapshot.tasks.length, 2);
  assert.equal(snapshot.containers.length, 2);
});

test("a child cleanup error during parent cancellation remains a failure", async t => {
  const { build } = await project(t, parent, {
    "sub/child.xml": '<workflow><step src="./job.mjs"/></workflow>',
    "sub/job.mjs": `
      import { retain } from "orcell/runtime";
      export default () => { retain(() => { throw Error("cleanup on abort"); }); };`,
  });
  const handle = startWorkflow((await build()).entryPath, {}, {
    logPath: false,
    onEvent(e) { if (e.type === "resource.retained") handle.abort("stop"); },
  });
  await assert.rejects(handle.result, /cleanup on abort/);
  assert.equal(handle.getRunSnapshot().status, "failed");
});

test("symlink entry and child definitions resolve each logical host project's imports and workflows", async t => {
  const { dir, source, build } = await project(t, `<workflow>
    <scope id="a" src="./a/link.xml"/><scope id="b" src="./b/link.xml"/>
    <output>[nodes.a,nodes.b]</output></workflow>`, {
    "shared.xml": `<workflow><step id="local" src="./step.mjs"/><step id="pkg" src="fixture-pkg"/>
      <scope id="nested" src="./nested.xml"/>
      <output>[nodes.local, nodes.pkg, nodes.nested, (await import("./expr.mjs")).value]</output></workflow>`,
  });
  const expected = [];
  const identities = [];
  for (const host of ["a", "b"]) {
    const root = join(dir, host);
    const pkg = join(root, "node_modules/fixture-pkg");
    const alias = join(root, "link.xml");
    await mkdir(pkg, { recursive: true });
    await symlink(join(dir, "shared.xml"), alias);
    await writeFile(join(pkg, "package.json"), '{"exports":"./index.mjs"}');
    await writeFile(join(pkg, "index.mjs"), `export default () => "${host}-pkg"`);
    await writeFile(join(root, "step.mjs"), `export default () => "${host}-step"`);
    await writeFile(join(root, "nested.xml"), `<workflow><output>"${host}-nested"</output></workflow>`);
    await writeFile(join(root, "expr.mjs"), `export const value = "${host}-expr"`);
    const artifact = await buildWorkflow(alias, dir);
    const direct = startWorkflow(artifact.entryPath, {}, { logPath: false });
    expected.push(await direct.result);
    assert.deepEqual(expected.at(-1), ["step", "pkg", "nested", "expr"].map(s => host + "-" + s));
    identities.push(direct.getRunSnapshot().definitionIdentity);
  }
  await validateWorkflow(source, { resources: true });
  const handle = startWorkflow((await build()).entryPath, {}, { logPath: false });
  assert.deepEqual(await handle.result, expected);
  const refs = handle.getRunSnapshot().nodes.filter(n => n.sourcePath === source);
  assert.deepEqual(refs.map(n => n.childDefinitionIdentity), identities);
  assert.notEqual(identities[0], identities[1]);
  assert.deepEqual(refs.map(n => n.childSourcePath), ["a", "b"].map(h => join(dir, h, "link.xml")));
  await rm(join(dir, "b/step.mjs"));
  await validateWorkflow(source);
  await assert.rejects(validateWorkflow(source, { resources: true }), /b\/step.mjs/);
});

test("cached descendants cannot re-enter the physical XML of a new ancestor", async t => {
  const { dir, source, build } = await project(t, '<workflow><scope src="./cached.xml"/><scope src="./sub/link.xml"/></workflow>', {
    "cached.xml": '<workflow><scope src="./shared.xml"/></workflow>',
    "shared.xml": '<workflow><scope src="./next.xml"/></workflow>',
    "next.xml": "<workflow/>",
    "sub/next.xml": '<workflow><scope src="../cached.xml"/></workflow>',
  });
  await symlink(join(dir, "shared.xml"), join(dir, "sub/link.xml"));
  for (const run of [build, () => validateWorkflow(source)]) {
    await assert.rejects(run(), /Circular workflow reference: .*shared.xml -> .*next.xml -> .*cached.xml -> .*shared.xml/);
  }
});

test("effective input belongs to each nested invocation after defaults and overrides bind", async t => {
  const { dir, build } = await project(t, `<workflow>
    <input name="root">"root"</input>
    <step id="driver" src="./driver.mjs"/>
    <scope id="call" src="./child.xml"><input name="label">"default call"</input></scope>
    <output>nodes.driver</output></workflow>`, {
    "driver.mjs": `
      import { invoke, wait } from "orcell/runtime";
      export default () => Promise.all(["one", "two"].map(label => wait(invoke("call", { label }))));`,
    "child.xml": `<workflow><input name="label"/><input name="options">({ tag: input.label })</input>
      <scope id="leaf" src="./leaf.xml"><input name="options">input.options</input></scope>
      <output>nodes.leaf</output></workflow>`,
    "leaf.xml": `<workflow><input name="options">({ tag: "unused" })</input><input name="count">2</input>
      <output>input.options.tag</output></workflow>`,
  });
  const { entryPath } = await build();
  for (const includeValues of [true, false]) {
    const handle = startWorkflow(entryPath, {}, {
      includeValues, historyLimit: Infinity, logDirectory: dir,
      onEvent(e) { if (e.type === "container.input") e.input.options.tag = "observer mutation"; },
    });
    assert.deepEqual(await handle.result, ["one", "two"]);
    const live = handle.getRunSnapshot();
    assert.deepEqual(await replayRunEvents(handle.logPath), live);
    const events = live.history.filter(e => e.type === "container.input");
    const children = live.containers.filter(c => c.parentInstanceId);
    assert.equal(children.length, 6);
    assert.equal(events.length, includeValues ? 6 : 0);
    if (!includeValues) {
      assert.ok(children.every(c => !Object.hasOwn(c, "input")));
      continue;
    }
    assert.deepEqual(live.history.filter(e => e.type === "workflow.input").map(e => e.input), [{ root: "root" }]);
    for (const child of children) {
      const task = live.tasks.find(task => task.taskId === child.taskId);
      const event = events.find(e => e.instanceId === child.instanceId);
      assert.deepEqual(event.input, child.input);
      if (task.nodeId === "call") {
        assert.deepEqual(child.input, { label: task.input.label, options: { tag: task.input.label } });
        assert.deepEqual(Object.keys(task.input), ["label"]);
      } else {
        const caller = children.find(c => c.instanceId === child.parentInstanceId);
        assert.deepEqual(task.input, { options: caller.input.options });
        assert.deepEqual(child.input, { ...task.input, count: 2 });
      }
    }
    // Earlier v2 artifacts emitted the same stream without effective input events.
    const legacy = live.history.filter(e => e.type !== "container.input").map((e, i) => ({ ...e, sequence: i + 1 }));
    const path = join(dir, "legacy.jsonl");
    await writeFile(path, legacy.map(e => JSON.stringify(e)).join("\n") + "\n");
    const replay = await replayRunEvents(path);
    assert.equal(replay.status, "completed");
    assert.ok(replay.containers.every(c => !Object.hasOwn(c, "input")));
  }
});

test("non-JSON child defaults retain live event types and replay the container omission", async t => {
  const { dir, build } = await project(t, '<workflow><scope id="child" src="./child.xml"/><output>nodes.child</output></workflow>', {
    "child.xml": '<workflow><input name="n">1n</input><output>42</output></workflow>',
  });
  const errors = [], inputs = [];
  const handle = startWorkflow((await build()).entryPath, {}, {
    includeValues: true, historyLimit: Infinity, logDirectory: dir,
    onLogError(e) { errors.push(e.message); },
    onEvent(e) { if (e.type === "container.input") inputs.push(e.input); },
  });
  assert.equal(await handle.result, 42);
  assert.deepEqual(inputs, [{ n: 1n }]);
  assert.deepEqual(errors, ["bigint"]);
  const live = handle.getRunSnapshot();
  assert.equal(live.containers.find(c => c.parentInstanceId).inputOmitted, "bigint");
  assert.deepEqual(await replayRunEvents(handle.logPath), live);
});
