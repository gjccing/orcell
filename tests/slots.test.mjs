import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildWorkflow, runWorkflow, startWorkflow, validateWorkflow } from "orcell";
import { replayRunEvents } from "orcell/events";

async function project(t, files) {
  const dir = await mkdtemp(join(tmpdir(), "orcell-slots-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  const source = join(dir, "root.xml");
  const build = () => buildWorkflow(source, join(dir, "out"));
  return { dir, source, build, run: async () => runWorkflow((await build()).entryPath) };
}

test("composes default and named slots in template order with optional empty slots", async t => {
  const { source, run } = await project(t, {
    "root.xml": `<workflow>
      <input name="value">42</input>
      <scope id="work" src="./template.xml">
        <slot name="after"><output>nodes.process</output></slot>
        <input name="value">input.value + 1</input>
        <step id="process" src="./compute.mjs"><input name="n">nodes.prepare</input></step>
        <comment text="enabled"><slot name="before">
          <step id="prepare" src="./compute.mjs"><input name="n">input.value</input></step>
        </slot></comment>
      </scope>
      <output>nodes.work</output>
    </workflow>`,
    "template.xml": `<workflow>
      <input name="value"/>
      <slot name="before"/>
      <slot/>
      <slot name="unused"/>
      <slot name="after"/>
    </workflow>`,
    "compute.mjs": "export default ({ n }) => n + 1;",
  });
  await validateWorkflow(source, { resources: true });
  assert.equal(await run(), 45);
});

test("rejects undeclared and repeated slots, malformed declarations and JS step fills", async t => {
  const { dir, source } = await project(t, {
    "root.xml": '<workflow/>',
    "template.xml": '<workflow/>',
  });
  for (const [src, call, template, expected] of [
    ["template.xml", '<slot name="other"/>', '<slot/>', /Undeclared slot "other"/],
    ["template.xml", '<step src="./x.mjs"/>', "", /Undeclared default slot/],
    ["template.xml", '<slot name="x"/><slot name="x"/>', '<slot name="x"/>', /Duplicate fill for slot "x"/],
    ["template.xml", "", "<slot/><slot/>", /Duplicate declaration of default slot/],
    ["template.xml", "", '<slot name="x"/><scope><slot name="x"/></scope>', /Duplicate declaration of slot "x"/],
    ["template.xml", "", '<slot><output>1</output></slot>', /Slot declarations must be empty/],
    ["template.xml", "<slot/>", "<slot/>", /Use unwrapped children/],
    ["x.mjs", '<slot name="x"/>', "", /Unknown element slot/],
  ]) {
    const tag = src.endsWith(".xml") ? "scope" : "step";
    await writeFile(source, `<workflow><${tag} src="./${src}">${call}</${tag}></workflow>`);
    await writeFile(join(dir, "template.xml"), `<workflow>${template}</workflow>`);
    await assert.rejects(validateWorkflow(source), error =>
      expected.test(error.message) || error.issues?.some(issue => expected.test(issue.message)));
  }
});

test("uses each XML origin for modules, contracts, imports and child references", async t => {
  const { dir, source, build } = await project(t, {
    "root.xml": `<workflow>
      <input name="secret">19</input>
      <scope id="first" src="./templates/template.xml">
        <input name="value">input.secret</input>
        <step id="fromCaller" src="./local.mjs"><input name="v" schema="./value.json">input.value</input></step>
        <scope id="nested" src="./nested.xml"/>
        <slot name="out"><output name="provided" schema="./value.json">
          await import("./value.mjs").then(x => nodes.fromCaller + x.value + nodes.nested)
        </output></slot>
      </scope>
      <scope id="second" src="./templates/template.xml">
        <input name="value">5</input>
        <slot name="out"><output name="provided">input.value * 2</output></slot>
      </scope>
      <output>[nodes.first, nodes.second]</output>
    </workflow>`,
    "templates/template.xml": `<workflow>
      <input name="value"/>
      <step id="fromTemplate" src="./local.mjs"><input name="v" schema="./value.json">
        (await import("./value.mjs")).value
      </input></step>
      <slot/>
      <output name="native" schema="./value.json">nodes.fromTemplate</output>
      <output name="isolated">!Object.hasOwn(input, "secret")</output>
      <slot name="out"/>
    </workflow>`,
    "nested.xml": "<workflow><output>100</output></workflow>",
    "local.mjs": "export default ({ v }) => v + 1;",
    "templates/local.mjs": "export default ({ v }) => v + '!';",
    "value.mjs": "export const value = 2;",
    "templates/value.mjs": "export const value = 'template';",
    "value.json": '{"type":"integer"}',
    "templates/value.json": '{"type":"string"}',
  });
  await validateWorkflow(source, { resources: true });
  const { entryPath } = await build();
  const logPath = join(dir, "slot.jsonl");
  const handle = startWorkflow(entryPath, {}, { logPath });
  assert.deepEqual(await handle.result, [
    { native: "template!", isolated: true, provided: 122 },
    { native: "template!", isolated: true, provided: 10 },
  ]);
  const live = handle.getRunSnapshot();
  const replay = await replayRunEvents(logPath);
  assert.equal(replay.status, "completed");
  assert.equal(replay.definitionIdentity, live.definitionIdentity);
  const definition = live.history.find(e => e.type === "workflow.definition");
  const first = definition.nodes.find(n => n.nodeId === "first");
  const second = definition.nodes.find(n => n.nodeId === "second");
  assert.notEqual(first.childDefinitionIdentity, second.childDefinitionIdentity);
  assert.equal(definition.nodes.find(n => n.nodeId === "fromCaller").sourcePath, source);
  assert.equal(definition.nodes.find(n => n.nodeId === "fromCaller").definitionIdentity, first.childDefinitionIdentity);
  assert.equal(definition.nodes.find(n => n.nodeId === "fromTemplate").sourcePath, join(dir, "templates/template.xml"));
  await writeFile(source, (await readFile(source, "utf8")).replace("* 2", "* 3"));
  const changed = startWorkflow((await build()).entryPath, {}, { logPath: false });
  await changed.result;
  assert.notEqual(changed.getRunSnapshot().definitionIdentity, live.definitionIdentity);
});

test("reports inserted source locations and rejects cycles through inserted references", async t => {
  const { source } = await project(t, {
    "root.xml": "<workflow/>",
    "templates/template.xml": "<workflow><slot/></workflow>",
    "inner.xml": '<workflow><scope src="./root.xml"/></workflow>',
  });
  for (const [inserted, reason] of [
    ['<output schema="./absent.json">1</output>', /root.xml:3:\d+ schema \.\/absent.json/],
    ['<step src="./absent.mjs"/>', /root.xml:3:\d+.*absent.mjs/],
    ['<output>1 +</output>', /Invalid expression at .*root.xml:3:\d+/],
    ['<unknown/>', /root.xml:3:\d+: Unknown element unknown/],
    ['<scope src="./inner.xml"/>', /Circular workflow reference: .*root.xml -> .*template.xml -> .*inner.xml -> .*root.xml/],
  ]) {
    await writeFile(source, `<workflow>
      <scope src="./templates/template.xml">
        ${inserted}
      </scope>
    </workflow>`);
    await assert.rejects(validateWorkflow(source, { resources: true }), reason);
  }
});

test("permits finite nesting of the same template through authored slot content", async t => {
  const { run } = await project(t, {
    "root.xml": `<workflow>
      <scope id="outer" src="./template.xml">
        <scope id="inner" src="./template.xml"><output>27</output></scope>
        <output>nodes.inner</output>
      </scope>
      <output>nodes.outer</output>
    </workflow>`,
    "template.xml": "<workflow><slot/></workflow>",
  });
  assert.equal(await run(), 27);
});

test("detects recursive slot variants when the same template is reached through growing symlink paths", async t => {
  const { dir, source } = await project(t, {
    "root.xml": '<workflow><scope src="./templates/template.xml"/></workflow>',
    "templates/template.xml": `<workflow>
      <scope src="./again/template.xml"><output>17</output></scope>
      <slot/>
    </workflow>`,
  });
  await symlink(".", join(dir, "templates/again"));
  await assert.rejects(validateWorkflow(source), /Circular workflow reference: .*root.xml -> .*template.xml -> .*template.xml/);
});

test("rejects a template-generated recursive call whose slot changes on every load", async t => {
  const { source, build } = await project(t, {
    "root.xml": '<workflow><scope src="./template.xml"/></workflow>',
    "template.xml": '<workflow><import src="./vary.mjs"/><slot/><again/></workflow>',
    "vary.mjs": `
      let n = 0;
      export default { tags: { again(node) {
        if (++n > 8) throw Error("fixture stop");
        return { ...node, name: "scope", attributes: [{ name: "src", value: "./template.xml" }],
          children: [{ ...node, name: "scope", attributes: [{ name: "id", value: "v" + n }] }] };
      } } };
    `,
  });
  for (const compile of [() => validateWorkflow(source), build]) {
    await assert.rejects(compile(), /template\.xml:1:\d+ -> .*Circular workflow reference/);
  }
});

test("finite generated caller nesting may share one source position and one template", async t => {
  const { run } = await project(t, {
    "root.xml": '<workflow><import src="./finite.mjs"/><nest/></workflow>',
    "template.xml": '<workflow><slot/></workflow>',
    "finite.mjs": `export default { tags: { nest(node) {
      const output = value => ({ ...node, name: "output", children: [{ type: "text", value }] });
      const call = children => ({ ...node, name: "scope",
        attributes: [{ name: "id", value: "x" }, { name: "src", value: "./template.xml" }], children });
      let children = [output("42")];
      for (let i = 0; i < 5; i++) children = [call(children), output("nodes.x")];
      return children;
    } } };`,
  });
  assert.equal(await run(), 42);
});
