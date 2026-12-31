import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { generateFunctionModules } from "../dist/compiler/steps/function-module-generator.js";
import { loadStepFunction } from "../dist/kernel/function-loader.js";
import { parseXml } from "../dist/language/xml.js";
import { transformWorkflow } from "../dist/language/transform.js";

function step(id, src) {
  return { kind: "step", ...(id === undefined ? {} : { id }), inputs: [], source: { kind: "external", src } };
}
function scope(id, children) {
  return { kind: "scope", ...(id === undefined ? {} : { id }), inputs: [], outputs: [], children };
}
function workflow(children, sourcePath = "calculate.xml") {
  return { kind: "workflow", sourcePath, inputs: [], outputs: [], children };
}
function plan(children, sourcePath) {
  return generateFunctionModules(workflow(children, sourcePath));
}

async function withModules(sources, run) {
  const directory = await mkdtemp(join(tmpdir(), "orcell-function-modules-"));
  try {
    for (const [file, content] of Object.entries(sources)) await writeFile(join(directory, file), content);
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("plans a single external step module", () => {
  const result = plan([step("prepare", "./prepare.mjs")]);
  assert.deepEqual(result, { sourcePath: "calculate.xml", modules: [{ kind: "external", path: [0], id: "prepare", src: "./prepare.mjs", sourcePath: "calculate.xml" }] });
});

test("derives identities from executable child index paths", () => {
  const result = plan([step("prepare", "./a.mjs"), scope("process", [step("calculate", "./b.mjs"), step("finish", "./c.mjs")]), step("done", "./d.mjs")]);
  assert.deepEqual(result.modules.map(module => module.path), [[0], [1, 0], [1, 1], [2]]);
  assert.deepEqual(result.modules.map(module => module.src), ["./a.mjs", "./b.mjs", "./c.mjs", "./d.mjs"]);
});

test("preserves distinct external module references", () => {
  const result = plan([step("a", "./one.mjs"), step("b", "./two.mjs")]);
  assert.notEqual(result.modules[0].src, result.modules[1].src);
});

test("maps nested scopes to hierarchical identity paths", () => {
  const result = plan([step("first", "./a.mjs"), scope("outer", [scope("inner", [step("deep", "./b.mjs")])])]);
  assert.deepEqual(result.modules.map(module => module.path), [[0], [1, 0, 0]]);
});

test("keeps the same step id distinct across scopes", () => {
  const result = plan([scope("left", [step("calculate", "./shared.mjs")]), scope("right", [step("calculate", "./shared.mjs")])]);
  assert.deepEqual(result.modules.map(module => module.id), ["calculate", "calculate"]);
  assert.deepEqual(result.modules.map(module => module.path), [[0, 0], [1, 0]]);
  assert.deepEqual(result.modules.map(module => module.src), ["./shared.mjs", "./shared.mjs"]);
});

test("keeps original ids independent of external filenames", () => {
  const result = plan([step("CON", "./a.mjs"), step("../escape", "./b.mjs"), scope("..\\scope", [step("a/b", "./c.mjs")])]);
  assert.deepEqual(result.modules.map(module => module.id), ["CON", "../escape", "a/b"]);
  assert.deepEqual(result.modules.map(module => module.src), ["./a.mjs", "./b.mjs", "./c.mjs"]);
});

test("assigns index paths to anonymous steps and scopes", () => {
  const result = plan([step(undefined, "./a.mjs"), scope(undefined, [step(undefined, "./b.mjs")])]);
  assert.ok(result.modules.every(module => !Object.hasOwn(module, "id")));
  assert.deepEqual(result.modules.map(module => module.path), [[0], [1, 0]]);
});

test("repeats generation with identical results", () => {
  const model = workflow([step("prepare", "./a.mjs"), scope("group", [step(undefined, "./b.mjs")])]);
  assert.deepEqual(generateFunctionModules(model), generateFunctionModules(model));
});

test("gives every step a unique identity even when src is shared", () => {
  const result = plan([step("calculate", "./a.mjs"), scope("left", [step("calculate", "./a.mjs")]), scope("right", [step("calculate", "./a.mjs")])]);
  const keys = result.modules.map(module => JSON.stringify(module.path));
  assert.equal(new Set(keys).size, keys.length);
});

test("does not modify the original core model", () => {
  const model = workflow([step("first", "./a.mjs"), scope("nested", [step("load", "./b.mjs")])]);
  const before = structuredClone(model);
  generateFunctionModules(model);
  assert.deepEqual(model, before);
});

test("preserves external src content exactly after XML decoding", () => {
  const transformed = transformWorkflow(parseXml('<workflow><step id="prepare" src=" ./steps/a&amp;b #1.mjs " /></workflow>'), "calculate.xml");
  assert.equal(transformed.ok, true);
  assert.equal(generateFunctionModules(transformed.model).modules[0].src, " ./steps/a&b #1.mjs ");
});

test("preserves synchronous and asynchronous external default exports", async () => {
  await withModules({ "sync.mjs": "export default input => input.number * 2;", "async.mjs": "export default async input => input.number + 1;" }, async directory => {
    const result = plan([step("sync", "./sync.mjs"), step("async", "./async.mjs")]);
    const [sync, async] = await Promise.all(result.modules.map(module => loadStepFunction(pathToFileURL(join(directory, module.src)))));
    assert.equal(await sync({ number: 4 }), 8);
    assert.equal(await async({ number: 4 }), 5);
  });
});

test("isolates identical module-level variable names in different external modules", async () => {
  await withModules({ "first.mjs": "let local = 1; export default () => ++local;", "second.mjs": "let local = 10; export default () => ++local;" }, async directory => {
    const result = plan([step("first", "./first.mjs"), step("second", "./second.mjs")]);
    const [first, second] = await Promise.all(result.modules.map(module => loadStepFunction(pathToFileURL(join(directory, module.src)))));
    assert.equal(await first({}), 2);
    assert.equal(await second({}), 11);
    assert.equal(await first({}), 3);
  });
});

test("never plans generated step files or source bodies", () => {
  const result = plan([step("load", "./load.ts"), step("prepare", "./prepare.mjs")]);
  for (const module of result.modules) {
    assert.equal(module.kind, "external");
    assert.equal(Object.hasOwn(module, "filePath"), false);
    assert.equal(Object.hasOwn(module, "source"), false);
  }
});

test("preserves external src and original workflow source path", () => {
  const result = plan([scope("group", [step("load", "../lib/load.ts")])], "workflows/calculate.xml");
  assert.equal(result.sourcePath, "workflows/calculate.xml");
  assert.deepEqual(result.modules[0], { kind: "external", path: [0, 0], id: "load", src: "../lib/load.ts", sourcePath: "workflows/calculate.xml" });
});

test("generates an empty plan for a workflow with no steps", () => {
  assert.deepEqual(plan([scope("empty", [])], "empty.xml"), { sourcePath: "empty.xml", modules: [] });
});

test("does not load or execute external source during generation", async () => {
  await withModules({ "bad.mjs": 'throw new Error("should-not-run"); export default () => 1;' }, directory => {
    const result = plan([step("bad", "./bad.mjs")], join(directory, "workflow.xml"));
    assert.equal(result.modules[0].src, "./bad.mjs");
    assert.equal(result.modules[0].kind, "external");
  });
});
