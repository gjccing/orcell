import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildWorkflow, runWorkflow, validateWorkflow } from "orcell";

async function project(t, files) {
  const dir = await mkdtemp(join(tmpdir(), "orcell-extensions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function write(name, content) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  await Promise.all(Object.entries(files).map(([name, content]) => write(name, content)));
  const source = join(dir, "main.xml");
  return {
    dir, source, write, validate: () => validateWorkflow(source),
    build: () => buildWorkflow(source, join(dir, "out")),
  };
}

test("XML import aliases use regular child Workflow calls and caller-scoped slots", async t => {
  const { build } = await project(t, {
    "main.xml": `<workflow>
      <task id="work"><input name="value">22</input><output>input.value * 2</output></task>
      <comment text="config"><import src="./lib/template.xml" as="task"/></comment>
      <output>nodes.work</output>
    </workflow>`,
    "lib/template.xml": '<workflow><input name="value"/><slot/></workflow>',
  });
  assert.equal(await runWorkflow((await build()).entryPath, {}, { logPath: false }), 44);
});

test("resolves compiler modules from the host and ignores imports in disabled comments", async t => {
  const { validate, write } = await project(t, {
    "main.xml": `<workflow>
      <import src="fixture-ext"/>
      <comment disabled="true" text="off"><import src="unavailable"/><unknown/></comment>
    </workflow>`,
    "node_modules/fixture-ext/package.json": '{"name":"fixture-ext","type":"module","exports":"./entry.js"}',
    "node_modules/fixture-ext/entry.js": "export default {};",
  });
  await validate();
  await write("main.xml", '<workflow><import src="unavailable"/></workflow>');
  await assert.rejects(validate(), /main.xml:1:\d+: Cannot load extension unavailable/);
});

test("rejects reserved and conflicting aliases and keeps aliases document-scoped", async t => {
  const { validate, write } = await project(t, {
    "main.xml": '<workflow/>',
    "template.xml": '<workflow><task/></workflow>',
  });
  for (const [xml, message] of [
    ['<import src="./template.xml" as="step"/>', /nonreserved tag name/],
    ['<import src="./template.xml" as="task"/><import src="./template.xml" as="task"/>', /Conflicting extension tag "task"/],
    ['<import src="./template.xml" as="task"/><task/>', /Unknown element task/],
    ['<import src="./template.xml" as="task"><scope/></import>', /import must be empty/],
    ['<import src="./template.xml" as="task"/><scope><import src="./template.xml" as="other"/></scope>', /import is only allowed at the workflow root/],
  ]) {
    await write("main.xml", `<workflow>${xml}</workflow>`);
    await assert.rejects(validate(), message);
  }
});

test("JavaScript tags compose with nested tags and XML aliases using immutable source nodes", async t => {
  const { build, validate } = await project(t, {
    "main.xml": `<workflow>
      <import src="./extension.mjs"/>
      <import src="./template.xml" as="template"/>
      <template id="wrapped">
        <group id="outer"><group id="inner"><answer/></group><output>nodes.inner</output></group>
        <output>nodes.outer</output>
      </template>
      <output>nodes.wrapped</output>
    </workflow>`,
    "template.xml": '<workflow><slot/></workflow>',
    "extension.mjs": `
      export default { tags: {
        group(node, source) {
          if (!Object.isFrozen(node) || !Object.isFrozen(node.children)
              || !Object.isFrozen(node.attributes[0]) || !source.sourcePath.endsWith("/main.xml")
              || !source.location.line) throw Error("missing immutable source information");
          return { ...node, name: "scope" };
        },
        answer(node) {
          return { ...node, name: "output", children: [{ type: "text", value: "42" }] };
        },
      } };
    `,
  });
  await validate();
  assert.equal(await runWorkflow((await build()).entryPath, {}, { logPath: false }), 42);
});

test("rejects JS tag registration conflicts and does not leak names into a second document", async t => {
  const { dir, write, validate } = await project(t, {
    "main.xml": '<workflow><import src="./extension.mjs"/><sample/></workflow>',
    "extension.mjs": 'export default { tags: { sample: () => [] } };',
    "reserved.mjs": 'export default { tags: { comment: () => [] } };',
    "isolated.xml": '<workflow><sample/></workflow>',
  });
  await validate();
  await assert.rejects(validateWorkflow(join(dir, "isolated.xml")), error =>
    error.issues.some(issue => issue.message === "Unknown element sample"));
  await write("main.xml", '<workflow><import src="./reserved.mjs"/></workflow>');
  await assert.rejects(validate(), /Invalid or reserved extension tag "comment"/);
  await write("main.xml", '<workflow><import src="./extension.mjs"/><import src="./x.xml" as="sample"/></workflow>');
  await assert.rejects(validate(), /Conflicting extension tag "sample"/);
});
