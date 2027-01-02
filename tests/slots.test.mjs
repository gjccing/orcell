import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildWorkflow, runWorkflow, validateWorkflow } from "orcell";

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
  return { dir, source, build, run: async () => runWorkflow((await build()).entryPath, {}, { logPath: false }) };
}

test("composes default and named slots in template order with optional empty slots", async t => {
  const { source, run } = await project(t, {
    "root.xml": `<workflow>
      <input name="value">42</input>
      <step id="work" src="./template.xml">
        <slot name="after"><output>nodes.process</output></slot>
        <input name="value">input.value + 1</input>
        <step id="process" src="./compute.mjs"><input name="n">nodes.prepare</input></step>
        <comment text="enabled"><slot name="before">
          <step id="prepare" src="./compute.mjs"><input name="n">input.value</input></step>
        </slot></comment>
      </step>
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
    await writeFile(source, `<workflow><step src="./${src}">${call}</step></workflow>`);
    await writeFile(join(dir, "template.xml"), `<workflow>${template}</workflow>`);
    await assert.rejects(validateWorkflow(source), error =>
      expected.test(error.message) || error.issues?.some(issue => expected.test(issue.message)));
  }
});
