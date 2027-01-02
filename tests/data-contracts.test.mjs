import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildWorkflow, runWorkflow, validateWorkflow } from "orcell";

async function fixture(t, xml, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orcell-contract-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = (name, text) => writeFile(join(dir, name), text);
  await put("root.xml", xml);
  for (const [name, value] of Object.entries(files)) await put(name, value);
  const source = join(dir, "root.xml");
  return { dir, source, put, build: () => buildWorkflow(source, join(dir, "out")) };
}

test("validate and build check local schema documents, including unused definitions", async t => {
  const { source, put, build } = await fixture(t, `<workflow>
    <input name="value" schema="./contract.json"/>
    <step src="./boom.mjs"/>
    <comment disabled="true" text="unused"><output schema="./absent">0</output></comment>
  </workflow>`, { "boom.mjs": 'throw Error("module evaluated")' });
  const good = JSON.stringify({
    $defs: { item: { type: "string" } }, items: { $ref: "#/$defs/item" },
    examples: [{ $ref: "some literal text" }], properties: { $ref: true },
  });
  for (const content of [undefined, "{invalid", "5", '{"type":"bogus"}',
    '{"$schema":"https://json-schema.org/draft-07/schema"}',
    '{"$ref":"#/$defs/absent"}', '{"$defs":{"bad":{"$ref":"#/absent"}}}',
    '{"$defs":{"bad":{"type":"bad"}}}', '{"$ref":"./cross-file.json"}',
    '{"$ref":"https://json-schema.org/draft/2020-12/schema"}',
    '{"$ref":"#/extra","extra":{"$ref":"https://json-schema.org/draft/2020-12/schema"}}',
    '{"$defs":{"unused":{"$ref":"https://example.invalid/schema"}}}']) {
    if (content !== undefined) await put("contract.json", content);
    for (const check of [build, () => validateWorkflow(source)]) {
      await assert.rejects(check(), /root.xml:2:\d+ schema .\/contract.json/);
    }
  }
  await put("contract.json", good);
  await validateWorkflow(source, { resources: true });
  await build();
  for (const ref of ["bare.json", "https://example.invalid/schema"]) {
    await put("root.xml", `<workflow><output schema="${ref}">0</output></workflow>`);
    await assert.rejects(build(), /explicit local schema path/);
  }
});

test("logical XML paths locate schemas and moved artifacts share prepared definitions", async t => {
  const { dir, build, put } = await fixture(t, "");
  await mkdir(join(dir, "physical"));
  const contract = join(dir, "value #.json");
  await put("value #.json", '{"type":"string","minLength":1}');
  await symlink(contract, join(dir, "alias.json"));
  await put("physical/child.xml", '<workflow><output schema="./alias.json">"ok"</output></workflow>');
  await symlink(join(dir, "physical/child.xml"), join(dir, "alias.xml"));
  await put("root.xml", `<workflow><input name="x" schema="${contract}">"ok"</input>
    <scope id="call" src="./alias.xml"/><output schema="${pathToFileURL(contract)}">nodes.call</output></workflow>`);
  const { directory } = await build();
  assert.equal((await readdir(directory)).filter(f => f.startsWith("schema-")).length, 1);
  const moved = join(dir, "moved");
  await rename(directory, moved);
  for (const name of ["value #.json", "root.xml", "physical/child.xml"]) await rm(join(dir, name));
  assert.equal(await runWorkflow(join(moved, "workflow.gen.mjs")), "ok");
});

test("each graph reads a canonical schema once across children and root", async t => {
  const { dir, source, put, build } = await fixture(t,
    '<workflow><scope src="./a.xml"/><scope src="./b.xml"/><output schema="./schema.json">2</output></workflow>', {
      "schema.json": '{"type":"integer"}',
      "a.xml": '<workflow><output schema="./schema.json">1</output></workflow>',
      "b.xml": '<workflow><output schema="./alias.json">2</output></workflow>',
    });
  const schema = await fs.realpath(join(dir, "schema.json"));
  await symlink(schema, join(dir, "alias.json"));

  let reads = 0;
  const readFile = fs.readFile;
  const stub = t.mock.method(fs, "readFile", (...args) => {
    if (args[0] === schema) reads++;
    return readFile(...args);
  });
  syncBuiltinESMExports();
  try {
    await Promise.all([build(), validateWorkflow(source)]);
    assert.equal(reads, 2);
    await put("schema.json", '{"type":"string"}');
    const { entryPath } = await build();
    await assert.rejects(runWorkflow(entryPath), /must be string/);
    assert.equal(reads, 3);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});

test("schema changes update the declaring definition identity", async t => {
  const { put, build } = await fixture(t, '<workflow><scope src="./child.xml"/></workflow>', {
    "child.xml": '<workflow><output schema="./c.json">42</output></workflow>',
  });
  async function identity(schema) {
    await put("c.json", schema);
    const events = [];
    await runWorkflow((await build()).entryPath, {}, { onEvent: e => events.push(e) });
    return events.find(e => e.type === "workflow.definition").nodes[0].childDefinitionIdentity;
  }
  const before = await identity('{"type":"integer"}');
  assert.ok(before);
  assert.equal(await identity('{"type":"integer"}'), before);
  assert.notEqual(await identity('{"type":"number"}'), before);
});

const listContract = JSON.stringify({
  type: "object", required: ["list"], additionalProperties: false,
  properties: { unused: { default: 42 }, list: { type: "array", items: { $ref: "#/$defs/item" } } },
  $defs: { item: { enum: ["red", "blue"] } },
});

test("bindings validate each effective value, preserving defaults, overrides and output shape", async t => {
  const { build } = await fixture(t, `<workflow>
    <input name="a" schema="./list.json">({list:["red"]})</input>
    <input name="b" schema="./string.json">input.a.list[0]</input>
    <scope id="s"><input name="x" schema="./list.json">input.a</input>
      <output name="items" schema="./list.json">input.x</output></scope>
    <output name="result" schema="./list.json">nodes.s.items</output>
    <output name="tag" schema="./string.json">input.b</output>
  </workflow>`, { "list.json": listContract, "string.json": '{"type":"string","format":"email"}' });
  const { entryPath } = await build();
  assert.deepEqual(await runWorkflow(entryPath), { result: { list: ["red"] }, tag: "red" });
  const results = await Promise.all(["red", "blue"].map(color =>
    runWorkflow(entryPath, { a: { list: [color] }, b: "override" })));
  assert.deepEqual(results.map(r => r.result.list), [["red"], ["blue"]]);
  assert.equal(results[1].tag, "override");
  for (const [a, field] of [[{}, "/list"], [{ list: [], private: true }, "/private"],
    [{ list: ["SENSITIVE-VALUE"] }, "/list/0"], [{ list: "blue" }, "/list"]]) {
    await assert.rejects(runWorkflow(entryPath, { a }), error => {
      assert.match(error.message, /root.xml:2:\d+ input a/);
      assert.ok(error.message.includes("#" + field));
      assert.ok(!error.message.includes("SENSITIVE-VALUE"));
      return true;
    });
  }
});

test("contracted input excludes non-JSON before cloning and keeps preflight order", async t => {
  const { build } = await fixture(t, `<workflow><input name="x" schema="./any"/><input name="y"/>
    <output>input.x</output></workflow>`, { any: "true" });
  const { entryPath } = await build();
  const cycle = {}; cycle.self = cycle;
  for (const value of [new Date(), new Map(), new Set(), 9n, undefined, Infinity, NaN,
    cycle, new Uint8Array(2), Array(2), new (class Example {})(), Symbol(), () => 1]) {
    await assert.rejects(runWorkflow(entryPath, { x: { inner: value }, y: 1 }), /input x at #\/inner.*(JSON|cyclic)/);
  }
  await assert.rejects(runWorkflow(entryPath, { x: new Map() }), /Missing required input: y/);
  await assert.rejects(runWorkflow(entryPath, { x: new Map(), extra: 1 }), /Unknown input name: extra/);
  const d = new Date();
  assert.equal((await runWorkflow(entryPath, { x: 2, y: d })), 2);
});

test("unknown annotations cannot enable async validation or OpenAPI coercions", async t => {
  const { build } = await fixture(t, '<workflow><output schema="./c">null</output></workflow>', {
    c: '{"type":"integer","nullable":true,"$async":true}',
  });
  await assert.rejects(runWorkflow((await build()).entryPath), /output .*must be integer/);
});

test("scope, step and child contracts fail before dispatch or result publication", async t => {
  const { build, put } = await fixture(t, "", {
    c: '{"type":"integer"}', "boom.mjs": 'throw Error("unexpected import")',
    "child.xml": '<workflow><input name="n" schema="./c"/><output name="bad" schema="./c">"x"</output></workflow>',
  });
  for (const [body, reason] of [
    ['<scope id="n"><input name="x" schema="./c">null</input><step src="./boom.mjs"/></scope>', /input x/],
    ['<step id="n" src="./boom.mjs"><input name="x" schema="./c">"1"</input></step>', /input x/],
    ['<scope id="n"><output schema="./c">"secret"</output></scope>', /output \(unnamed\)/],
    ['<scope id="n" src="./child.xml"><input name="n">"x"</input></scope>', /child.xml:1:\d+ input n/],
    ['<scope id="n" src="./child.xml"><input name="n">1</input></scope>', /child.xml:1:\d+ output bad/],
  ]) {
    await put("root.xml", `<workflow>${body}</workflow>`);
    const events = [];
    await assert.rejects(runWorkflow((await build()).entryPath, {}, { onEvent: e => events.push(e) }), reason);
    assert.equal(events.at(-1).type, "workflow.failed");
    assert.ok(!events.some(e => e.type === "context.node.committed"));
  }
});

test("a bad explicit invocation cancels its live sibling and disposes retained resources", async t => {
  const { build } = await fixture(t, `<workflow><step src="./drive.mjs"/>
    <step id="live" src="./live.mjs"/><step id="bad" src="./missing.mjs"><input name="n" schema="./c"/></step>
  </workflow>`, {
    c: 'true',
    "drive.mjs": `import {invoke, unschedule, wait} from "orcell/runtime";
      export default async () => {
        unschedule("live"); unschedule("bad"); invoke("live");
        const gate = await import("./gate.mjs"); await gate.ready.promise;
        return wait(invoke("bad", {n: new (class Invalid {})()}));
      };`,
    "gate.mjs": 'export const ready = Promise.withResolvers()',
    "live.mjs": `import {retain,getSignal} from "orcell/runtime"; import {ready} from "./gate.mjs";
      export default () => {
        retain(() => {}); ready.resolve();
        return new Promise(resolve => getSignal().addEventListener("abort", resolve, {once:true}));
      };`,
  });
  const events = [];
  await assert.rejects(runWorkflow((await build()).entryPath, {}, { onEvent: e => events.push(e) }), /input n at #/);
  for (const type of ["task.cancelled", "resource.released", "workflow.failed"]) {
    assert.ok(events.some(e => e.type === type), type);
  }
});

test("declared JSON member names keep their ordinary meaning in a compiled contract", async t => {
  const { build, put } = await fixture(t,
    '<workflow><input name="data" schema="./c"/><output>input.data</output></workflow>', {
      c: '{"$id":"urn:example:contract","properties":{"__proto__":{"type":"integer"}},"additionalProperties":false}',
    });
  const { entryPath } = await build();
  const data = JSON.parse('{"__proto__":42}');
  assert.deepEqual(await runWorkflow(entryPath, { data }), data);
  await assert.rejects(runWorkflow(entryPath, { data: { ["__proto__"]: "wrong" } }), /#\/__proto__: must be integer/);
  await put("c", '{"const":{"__proto__":42}}');
  const constant = (await build()).entryPath;
  assert.deepEqual(await runWorkflow(constant, { data }), data);
  await assert.rejects(runWorkflow(constant, { data: {} }), /constant/);
});

test("an override bypasses an invalid default and an uncontracted output preserves clone types", async t => {
  const { build, put } = await fixture(t, `<workflow>
    <input name="n" schema="./c">new Date()</input>
    <output>new Map([["n", input.n]])</output></workflow>`, { c: '{"type":"integer"}' });
  const { entryPath } = await build();
  await assert.rejects(runWorkflow(entryPath), /root.xml:2:\d+ input n at #: expected a JSON object/);
  assert.deepEqual(await runWorkflow(entryPath, { n: 7 }), new Map([["n", 7]]));
  await put("root.xml", '<workflow><output schema="./c">({"a/b~": new Set()})</output></workflow>');
  await assert.rejects(runWorkflow((await build()).entryPath), /output \(unnamed\) at #\/a~1b~0: expected a JSON object/);
});

test("references reject annotation and literal targets during validate and build", async t => {
  const { source, build, put } = await fixture(t, '<workflow><output schema="./c">null</output></workflow>');
  for (const schema of [
    { $ref: "#/custom", custom: { type: "integer", nullable: true } },
    { $ref: "#/custom", custom: { $ref: "#/inner" }, inner: { type: "integer", nullable: true } },
    { $ref: "#hidden", custom: { $anchor: "hidden", type: "integer", nullable: true } },
    { $dynamicRef: "#hidden", custom: { $dynamicAnchor: "hidden", type: "integer", $async: true } },
    { $dynamicRef: "#/custom", custom: { type: "integer", nullable: true } },
    { $ref: "#/const", const: { type: "integer", nullable: true } },
    { $ref: "#/enum/0", enum: [{ type: "integer", nullable: true }] },
    { $defs: { unused: { $dynamicRef: "#/examples/0" } }, examples: [{ type: "integer" }] },
    { $ref: "#/properties", properties: { type: true } },
    { $ref: "#/custom", custom: false },
    { $ref: "./other.json#/$defs/item" },
    { $dynamicRef: "https://example.invalid/schema#item" },
  ]) {
    await put("c", JSON.stringify(schema));
    await assert.rejects(validateWorkflow(source), /same-document schema reference|schema position/i, JSON.stringify(schema));
    await assert.rejects(build(), /same-document schema reference|schema position/i, JSON.stringify(schema));
  }
});

test("references preserve nested schema positions and ignore schema-like literal entries", async t => {
  const literal = { type: "integer", nullable: true, $async: true, $ref: "https://example.invalid/schema" };
  const { source, build, put } = await fixture(t, `<workflow>
    <input name="value" schema="./c"/><output>input.value</output>
  </workflow>`);
  const schema = {
    $id: "https://example.invalid/root",
    type: "object",
    required: ["$ref", "entry", "fixed", "selected"],
    properties: {
      $ref: { type: "string" },
      entry: { $id: "entry", type: "integer", $defs: { "a/b~ %": { minimum: 1, nullable: true, type: "integer" } },
        $ref: "#/$defs/a~1b~0%20%25" },
      fixed: { const: literal },
      selected: { enum: [literal] },
    },
    $defs: {
      nested: { allOf: [{ $anchor: "choice", $ref: "#/properties/entry" }, true] },
    },
    allOf: [{ properties: { entry: { $ref: "#choice" } } }],
    custom: { $anchor: "choice" },
  };
  await put("c", JSON.stringify(schema));
  await validateWorkflow(source);
  const { entryPath } = await build();
  const value = { $ref: "data", entry: 42, fixed: literal, selected: literal };
  assert.deepEqual(await runWorkflow(entryPath, { value }), value);
  await assert.rejects(runWorkflow(entryPath, { value: { ...value, entry: null } }), /must be integer/);
  await assert.rejects(runWorkflow(entryPath, { value: { ...value, entry: 0 } }), /must be >= 1/);
  for (const field of ["fixed", "selected"]) {
    await assert.rejects(runWorkflow(entryPath, { value: { ...value, [field]: { ...literal, nullable: false } } }),
      /must be equal/);
  }
});

test("dynamic references keep recursive anchors and static schema targets", async t => {
  const { source, build, put } = await fixture(t,
    '<workflow><input name="value" schema="./c"/><output>input.value</output></workflow>');
  for (const [schema, valid, invalid] of [
    [{
      $dynamicAnchor: "node",
      type: "object",
      properties: { n: { type: "integer", nullable: true }, child: { $dynamicRef: "#%6eode" } },
    }, { n: 1, child: { n: 2 } }, { n: 1, child: { n: null } }],
    [{ $dynamicRef: "#/$defs/n", $defs: { n: { type: "integer", nullable: true } } }, 1, null],
    [{ $dynamicRef: "#integer", $defs: { n: { $dynamicAnchor: "integer", type: "integer" } } }, 1, null],
    [{ $ref: "#/$defs/min", $dynamicRef: "#integer",
      $defs: { min: { minimum: 1 }, n: { $anchor: "integer", type: "integer", nullable: true } } }, 1, 0],
    [{
      $id: "https://example.invalid/root",
      $dynamicAnchor: "node",
      type: "object",
      required: ["tag"],
      properties: { tag: { const: "outer" }, child: { $ref: "#/$defs/inner" } },
      $defs: { inner: { $id: "inner", $dynamicAnchor: "node", type: "object",
        properties: { child: { $dynamicRef: "#node" } } } },
    }, { tag: "outer", child: { child: { tag: "outer" } } }, { tag: "outer", child: { child: { tag: "inner" } } }],
  ]) {
    await put("c", JSON.stringify(schema));
    await validateWorkflow(source);
    const { entryPath } = await build();
    assert.deepEqual(await runWorkflow(entryPath, { value: valid }), valid);
    await assert.rejects(runWorkflow(entryPath, { value: invalid }), /must be integer|must be >= 1|must be equal to constant/);
  }
});
