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
  assert.equal(await runWorkflow((await build()).entryPath), 44);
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
  assert.equal(await runWorkflow((await build()).entryPath), 42);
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

test("attributes compose on Core and custom tags in name order independent of XML order", async t => {
  const { build, validate, write } = await project(t, {
    "main.xml": "",
    "extension.mjs": `
      const text = value => ({ type: "text", value });
      const edit = (node, op) => ({
        type: "element", name: node.name, attributes: [],
        children: [text(op(node.children[0].value))],
      });
      export default {
        tags: { number: node => ({ ...node, name: "output" }) },
        attributes: [
          { tag: "number", name: "plus", transform: (node, { attribute }) =>
            edit(node, value => "(" + value + ")+" + attribute.value) },
          { tag: "number", name: "double", transform: node => edit(node, value => "(" + value + ")*2") },
          { tag: "output", name: "triple", transform: node => edit(node, value => "(" + value + ")*3") },
        ],
      };
    `,
  });
  for (const attrs of ['plus="1" double=""', 'double="" plus="1"']) {
    await write("main.xml", `<workflow>
      <import src="./extension.mjs"/>
      <number name="custom" ${attrs}>3</number>
      <output name="core" triple="">5</output>
    </workflow>`);
    await validate();
    assert.deepEqual(await runWorkflow((await build()).entryPath), { custom: 7, core: 15 });
  }
});

test("an attribute can wrap a call while its remaining attributes still transform the original tag", async t => {
  const { build } = await project(t, {
    "main.xml": `<workflow>
      <import src="./extension.mjs"/>
      <import src="./template.xml" as="task"/>
      <task id="inner" surround="outer" value="9"/>
      <output>nodes.outer</output>
    </workflow>`,
    "template.xml": '<workflow><input name="n"/><output>input.n</output></workflow>',
    "extension.mjs": `
      const attr = (name, value) => ({ name, value });
      const element = (name, attributes, children) => ({ type: "element", name, attributes, children });
      const text = value => ({ type: "text", value });
      export default { attributes: [
        { tag: "task", name: "surround", transform: (node, { attribute }) => element("scope", [attr("id", attribute.value)], [
          node, element("output", [], [text("nodes.inner")]),
        ]) },
        { tag: "scope", name: "binding", transform: (node, { attribute }) => ({ ...node, attributes: [],
          children: [element("input", [attr("name", "n")], [text(attribute.value)])] }) },
        { tag: "task", name: "value", transform: (node, { attribute }) => ({
          ...node, attributes: [...node.attributes, attr("binding", attribute.value)],
        }) },
      ] };
    `,
  });
  assert.equal(await runWorkflow((await build()).entryPath), 9);
});

test("rejects collision with built-in, duplicate and pending modifier registrations", async t => {
  const { validate, write } = await project(t, {
    "main.xml": '<workflow><import src="./extension.mjs"/></workflow>',
  });
  for (const [registrations, expected] of [
    ['{ tag: "step", name: "src", transform: node => node }', /Invalid or reserved attribute "src"/],
    ['{ tag: "unregistered", name: "x", transform: node => node }', /Unknown attribute target tag "unregistered"/],
    ['{ tag: "output", name: "x", transform: node => node }, { tag: "output", name: "x", transform: node => node }',
      /Conflicting attribute "x" for tag "output"/],
  ]) {
    // Each fixture uses a separate URL to respect Node's ESM cache.
    const fresh = `extension-${expected.source.split(" ")[0]}.mjs`;
    await write(fresh, `export default { attributes: [${registrations}] };`);
    await write("main.xml", `<workflow><import src="./${fresh}"/></workflow>`);
    await assert.rejects(validate(), expected);
  }
  await write("main.xml", '<workflow><import src="./pending.mjs"/><step a="" b="" src="./unit.mjs"/></workflow>');
  await write("pending.mjs", `export default { attributes: [
    { tag: "step", name: "a", transform: node => ({ node: { ...node, name: "scope" }, remove: ["src"] }) },
    { tag: "step", name: "b", transform: node => node },
  ] };`);
  await assert.rejects(validate(), /attribute step.a conflicts with pending attribute "b"/);
});

test("traces and rejects JS cycles, including cycles crossing an XML alias", async t => {
  const { validate, write } = await project(t, {
    "main.xml": '<workflow/>',
    "extension.mjs": `
      export default {
        tags: {
          a: node => ({ ...node, name: "b" }),
          b: node => ({ ...node, name: "a" }),
          cyclic: node => {
            const output = { ...node, name: "scope", children: [] };
            output.children.push(output);
            return output;
          },
          duplicate: node => ({ ...node, name: "scope", attributes: [
            { name: "id", value: "one" }, { name: "id", value: "two" },
          ] }),
          async asyncTag() { throw Error("async failure"); },
          miss: node => ({ ...node, name: "unknown" }),
          extra: node => ({ ...node, name: "scope", attributes: [{ name: "unknown", value: "" }] }),
          newImport: node => ({ ...node, name: "import", attributes: [{ name: "src", value: "missing" }] }),
        },
        attributes: [
          { tag: "scope", name: "loop", transform: (node, { attribute }) => ({
            node: { ...node, name: "alias", attributes: [attribute] }, remove: ["src"],
          }) },
          { tag: "step", name: "drop", transform: () => ({ type: "element",
            name: "scope", attributes: [], children: [] }) },
        ],
      };
    `,
  });
  for (const [usage, expected] of [
    ["<a/>", /Recursive extension expansion: tag a -> tag b -> tag a/],
    ['<alias loop=""/>', /Recursive extension expansion: attribute scope.loop -> attribute scope.loop/],
    ["<cyclic/>", /tag cyclic transformer returned a cyclic XML tree/],
    ["<duplicate/>", /tag duplicate transformer returned duplicate attribute "id"/],
    ["<asyncTag/>", /tag asyncTag transformer must return synchronously/],
    ["<miss/>", /Unknown element unknown/],
    ["<extra/>", /scope does not accept attribute unknown/],
    ["<newImport/>", /import is only allowed at the workflow root/],
    ['<step src="./unit.mjs" drop="" unknown=""/>', /step does not accept attribute unknown/],
  ]) {
    await write("main.xml", `<workflow>
      <import src="./extension.mjs"/><import src="./unused.xml" as="alias"/>
      ${usage}
    </workflow>`);
    await assert.rejects(validate(), error => {
      if (!error.issues) return expected.test(error.message) && /main.xml:3:\d+/.test(error.message);
      return error.issues.some(issue => expected.test(issue.message) && issue.location.line === 3);
    });
  }
});

test("rejects forbidden original markup before imports and keeps disabled content inert", async t => {
  const { validate, write } = await project(t, {
    "main.xml": "<workflow/>",
    "extension.mjs": 'throw Error("extension loaded before validation");',
  });
  for (const [content, code] of [
    ['<import src="./extension.mjs"/><?unwanted test?>', "unsupported-processing-instruction"],
    ['<comment disabled="false"><import src="./extension.mjs"/></comment>', "missing-comment-text"],
  ]) {
    await write("main.xml", `<workflow>${content}</workflow>`);
    await assert.rejects(validate(), error => error.issues?.some(issue => issue.code === code));
  }
  await write("main.xml", `<workflow>
    <comment text="disabled" disabled="true">
      <?unwanted test?><import src="./extension.mjs"/>
      <unknown><import src="invalid"/></unknown>
    </comment>
  </workflow>`);
  await validate();
});

test("validate and build expand a trusted compiler module without loading workflow business steps", async t => {
  const { build, source } = await project(t, {
    "main.xml": `<workflow>
      <import src="./extension.mjs"/>
      <delegated/>
    </workflow>`,
    "extension.mjs": `export default { tags: {
      delegated: node => ({ ...node, name: "step", attributes: [{ name: "src", value: "./business.mjs" }] }),
    } };`,
    "business.mjs": 'throw Error("business module evaluated");',
  });
  await validateWorkflow(source, { resources: true });
  await build();
});

test("directive comments retain metadata and locations while disabled content stays inert", async t => {
  const { source, build } = await project(t, {
    "main.xml": `<workflow>
      <import src="./template.xml" as="custom"><comment text="load template"/></import>
      <slot><comment text="insert logic"><comment text="off" disabled="true">
        <import src="absent"/><slot/><bad/>
      </comment></comment></slot>
      <custom id="job"/><output>nodes.job</output>
    </workflow>`,
    "template.xml": '<workflow><output>42</output></workflow>',
  });
  const { readModel } = await import("../dist/compiler/steps/source.js");
  const { workflow } = await readModel(source);
  assert.deepEqual(workflow.metadata.map(m => [m.text, m.location.line]), [["load template", 2], ["insert logic", 3]]);
  assert.equal(workflow.metadata[1].children[0].disabled, true);
  assert.equal(await runWorkflow((await build()).entryPath), 42);
});

test("enabled directive comments cannot hide content or invalid metadata", async t => {
  const { write, validate } = await project(t, { "main.xml": "<workflow/>" });
  for (const [tag, open] of [["import", '<import src="./template.xml" as="custom">'], ["slot", "<slot>"]]) {
    for (const content of ['<comment text="active"><scope/></comment>', '<comment text="active">text</comment>']) {
      await write("main.xml", `<workflow>${open}${content}</${tag}></workflow>`);
      await assert.rejects(validate(), /must be empty/);
    }
    await write("main.xml", `<workflow>${open}<comment/></${tag}></workflow>`);
    await assert.rejects(validate(), error => error.issues.some(issue => issue.code === "missing-comment-text"));
  }
});
