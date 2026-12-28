import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkflow, runWorkflow } from "orcell";
import { parseXml } from "../dist/xml-parse.js";
import { validateWorkflowStructure } from "../dist/structure-validate.js";
import { transformWorkflow } from "../dist/model-transform.js";
import { generateFunctionModules } from "../dist/function-module-generator.js";

function validate(xml) {
  return validateWorkflowStructure(parseXml(xml));
}

function codes(result) {
  return result.issues.map((issue) => issue.code);
}

function assertValid(xml) {
  const result = validate(xml);
  assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
}

function assertInvalid(xml, expectedCodes) {
  const result = validate(xml);
  assert.equal(result.ok, false);
  for (const code of expectedCodes) {
    assert.equal(
      codes(result).includes(code),
      true,
      `expected ${code} in ${JSON.stringify(codes(result))}`,
    );
  }
}

function transform(xml, sourcePath = "workflow.xml") {
  return transformWorkflow(parseXml(xml), sourcePath);
}

function assertTransformed(xml, sourcePath = "workflow.xml") {
  const result = transform(xml, sourcePath);
  assert.equal(result.ok, true, JSON.stringify(result, null, 2));
  return result.model;
}

function stripLocations(value) {
  if (Array.isArray(value)) {
    return value.map(stripLocations);
  }
  if (value !== null && typeof value === "object") {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "location") {
        continue;
      }
      result[key] = stripLocations(item);
    }
    return result;
  }
  return value;
}

function elementChildren(node) {
  return node.children.filter((child) => child.type === "element");
}

function contentKinds(content) {
  return content.map((item) =>
    item.kind === "element" ? `element:${item.name}` : item.kind,
  );
}

const INLINE_STEP = `<step id="calc"><![CDATA[export default function () { return 3; }]]></step>`;

test("accepts description as a logical child of workflow and scope", () => {
  assertValid(`<workflow>
    <description>workflow note</description>
    <scope id="outer">
      <description>scope note</description>
      ${INLINE_STEP}
    </scope>
  </workflow>`);
});

test("rejects description outside workflow and scope", () => {
  assertInvalid(
    `<workflow><step src="./a.ts"><description>no</description></step></workflow>`,
    ["illegal-child"],
  );
  assertInvalid(
    `<workflow><input name="n"><description>no</description></input></workflow>`,
    ["illegal-child"],
  );
  assertInvalid(
    `<workflow><output><![CDATA[1]]><description>no</description></output></workflow>`,
    ["illegal-child"],
  );
});

test("accepts multiple descriptions in one container", () => {
  const model = assertTransformed(`<workflow>
    <description>first</description>
    <description>second</description>
    ${INLINE_STEP}
  </workflow>`);
  assert.deepEqual(
    model.metadata.map((item) => [item.kind, item.text]),
    [
      ["description", "first"],
      ["description", "second"],
    ],
  );
});

test("preserves description text, whitespace, and CDATA", () => {
  const model = assertTransformed(`<workflow>
    <description>
  keep  spaces
  <![CDATA[<not-a-tag>]]>
</description>
    ${INLINE_STEP}
  </workflow>`);
  assert.equal(
    model.metadata[0].text,
    "\n  keep  spaces\n  <not-a-tag>\n",
  );
});

test("requires comment text and allows optional type", () => {
  assertInvalid(`<workflow><comment>${INLINE_STEP}</comment></workflow>`, [
    "missing-comment-text",
  ]);
  assertInvalid(
    `<workflow><comment text="">${INLINE_STEP}</comment></workflow>`,
    ["empty-attribute-value"],
  );
  assertInvalid(
    `<workflow><comment text="   ">${INLINE_STEP}</comment></workflow>`,
    ["empty-attribute-value"],
  );
  assertValid(
    `<workflow><comment text="note">${INLINE_STEP}</comment></workflow>`,
  );
  assertValid(
    `<workflow><comment type="intent" text="note">${INLINE_STEP}</comment></workflow>`,
  );
});

test("accepts a custom comment type and rejects other attributes", () => {
  const model = assertTransformed(
    `<workflow><comment type="custom-kind" text="note">${INLINE_STEP}</comment></workflow>`,
  );
  assert.equal(model.metadata[0].type, "custom-kind");
  assertInvalid(
    `<workflow><comment text="note" id="x">${INLINE_STEP}</comment></workflow>`,
    ["unknown-attribute"],
  );
  assertInvalid(
    `<workflow><comment type="  " text="note">${INLINE_STEP}</comment></workflow>`,
    ["empty-attribute-value"],
  );
});

test("accepts and preserves an empty comment", () => {
  const model = assertTransformed(
    `<workflow><comment text="todo" />${INLINE_STEP}</workflow>`,
  );
  assert.equal(model.metadata[0].kind, "comment");
  assert.equal(model.metadata[0].text, "todo");
  assert.deepEqual(model.metadata[0].children, []);
  assert.deepEqual(model.metadata[0].content, []);
});

test("preserves nested comments", () => {
  const model = assertTransformed(`<workflow>
    <comment text="outer">
      <comment text="inner">${INLINE_STEP}</comment>
    </comment>
  </workflow>`);
  assert.equal(model.metadata[0].text, "outer");
  assert.equal(model.metadata[0].children[0].kind, "comment");
  assert.equal(model.metadata[0].children[0].text, "inner");
  assert.equal(model.children[0].id, "calc");
});

test("unwraps comments around multiple steps and scopes", () => {
  const model = assertTransformed(`<workflow>
    <comment text="處理訂單">
      <step id="a" src="./a.mjs" />
      <step id="b" src="./b.mjs" />
      <scope id="group">
        <step id="c" src="./c.mjs" />
      </scope>
    </comment>
  </workflow>`);
  assert.deepEqual(
    model.children.map((child) => [child.kind, child.id]),
    [
      ["step", "a"],
      ["step", "b"],
      ["scope", "group"],
    ],
  );
});

test("unwraps comments around input and output", () => {
  const model = assertTransformed(`<workflow>
    <comment text="io">
      <input name="n"><![CDATA[1]]></input>
      <output><![CDATA[input.n]]></output>
    </comment>
  </workflow>`);
  assert.equal(model.inputs[0].name, "n");
  assert.equal(model.inputs[0].expression, "1");
  assert.equal(model.outputs[0].expression, "input.n");
});

test("unwraps comments around description", () => {
  const model = assertTransformed(`<workflow>
    <comment text="docs">
      <description>hello</description>
    </comment>
    ${INLINE_STEP}
  </workflow>`);
  assert.equal(model.metadata[0].kind, "comment");
  assert.equal(model.metadata[0].children[0].kind, "description");
  assert.equal(model.metadata[0].children[0].text, "hello");
  assert.equal(model.children.length, 1);
});

test("allows comment inside description content", () => {
  const model = assertTransformed(`<workflow>
    <description>hello<comment text="note"> world</comment></description>
    ${INLINE_STEP}
  </workflow>`);
  assert.equal(model.metadata[0].kind, "description");
  assert.equal(model.metadata[0].text, "hello world");
  assert.equal(model.metadata[0].metadata[0].text, "note");
});

test("concatenates comment-wrapped JavaScript source without extra separators", () => {
  const model = assertTransformed(
    `<workflow><input name="price"><![CDATA[input.price]]><comment text="九折優惠"><![CDATA[ * 0.9]]></comment></input></workflow>`,
  );
  assert.equal(model.inputs[0].expression, "input.price * 0.9");
  assert.equal(model.inputs[0].metadata[0].text, "九折優惠");
});

test("preserves multiline template literal source wrapped by comments", () => {
  const model = assertTransformed(`<workflow>
    <step id="calc"><comment text="body"><![CDATA[export default function () {
  return \`line1
line2\`;
}]]></comment></step>
  </workflow>`);
  assert.equal(
    model.children[0].source.code,
    "export default function () {\n  return `line1\nline2`;\n}",
  );
});

test("rejects illegal structure inside comments", () => {
  assertInvalid(
    `<workflow><comment text="bad"><step /></comment></workflow>`,
    ["missing-step-source"],
  );
  assertInvalid(
    `<workflow><comment text="bad"><workflow /></comment></workflow>`,
    ["nested-workflow"],
  );
  assertInvalid(
    `<workflow><comment text="bad"><parallel /></comment></workflow>`,
    ["unknown-element"],
  );
});

test("detects duplicate ids and names across comments", () => {
  assertInvalid(
    `<workflow>
      <comment text="one"><step id="calc" src="./a.ts" /></comment>
      <comment text="two"><step id="calc" src="./b.ts" /></comment>
    </workflow>`,
    ["duplicate-node-id"],
  );
  assertInvalid(
    `<workflow>
      <comment text="one"><input name="n" /></comment>
      <comment text="two"><input name="n" /></comment>
    </workflow>`,
    ["duplicate-input-name"],
  );
  assertInvalid(
    `<workflow>
      <comment text="one"><output name="n"><![CDATA[1]]></output></comment>
      <comment text="two"><output name="n"><![CDATA[2]]></output></comment>
    </workflow>`,
    ["duplicate-output-name"],
  );
});

test("preserves metadata on the core model", () => {
  const model = assertTransformed(`<workflow>
      <description>workflow note</description>
      <comment type="intent" text="avoid double charge">
        <step id="calc" src="./calc.ts" />
      </comment>
    </workflow>`);
  const stripped = stripLocations(model);
  assert.equal(stripped.metadata[0].kind, "description");
  assert.equal(stripped.metadata[0].text, "workflow note");
  assert.equal(stripped.metadata[1].kind, "comment");
  assert.equal(stripped.metadata[1].text, "avoid double charge");
  assert.equal(stripped.metadata[1].type, "intent");
  assert.equal(
    stripped.metadata[1].content.some(
      (item) => item.kind === "element" && item.name === "step",
    ),
    true,
  );
  assert.equal("metadata" in model.children[0], false);
});

test("preserves content order and locations for comments wrapping steps", () => {
  const xml = `<workflow>
    <comment text="pair">
      <step id="a" src="./a.ts" />
      <step id="b" src="./b.ts" />
    </comment>
  </workflow>`;
  const document = parseXml(xml);
  const model = transformWorkflow(document, "workflow.xml").model;
  const comment = elementChildren(document.root)[0];
  const steps = elementChildren(comment);
  const contentSteps = model.metadata[0].content.filter(
    (item) => item.kind === "element" && item.name === "step",
  );

  assert.deepEqual(
    contentSteps.map((item) => item.location),
    steps.map((step) => step.location),
  );
  assert.deepEqual(
    model.metadata[0].content.map((item) => item.location),
    comment.children.map((child) => child.location),
  );
  assert.deepEqual(
    contentKinds(model.metadata[0].content).filter((kind) => kind === "element:step"),
    ["element:step", "element:step"],
  );
  assert.equal("metadata" in model.children[0], false);
  assert.equal("metadata" in model.children[1], false);
});

test("preserves mixed text, CDATA, XML comment, and element content order", () => {
  const xml = `<workflow>
    <step id="calc">
      <comment text="mix">prefix<![CDATA[export default function () { return 1; }]]><!-- note --><input name="n"><![CDATA[1]]></input></comment>
    </step>
  </workflow>`;
  const document = parseXml(xml);
  const model = transformWorkflow(document, "workflow.xml").model;
  const comment = elementChildren(elementChildren(document.root)[0])[0];

  assert.deepEqual(contentKinds(model.children[0].metadata[0].content), [
    "text",
    "cdata",
    "xml-comment",
    "element:input",
  ]);
  assert.deepEqual(
    model.children[0].metadata[0].content.map((item) => item.location),
    comment.children.map((child) => child.location),
  );
  assert.equal(model.children[0].metadata[0].content[0].value, "prefix");
  assert.equal(
    model.children[0].metadata[0].content[1].value,
    "export default function () { return 1; }",
  );
  assert.equal(model.children[0].metadata[0].content[2].value, " note ");
  assert.equal(model.children[0].metadata[0].content[3].name, "input");
});

test("preserves nested comment children and content correspondence", () => {
  const xml = `<workflow>
    <comment text="outer">
      <step id="a" src="./a.ts" />
      <comment text="inner">
        <step id="b" src="./b.ts" />
      </comment>
      <step id="c" src="./c.ts" />
    </comment>
  </workflow>`;
  const document = parseXml(xml);
  const model = transformWorkflow(document, "workflow.xml").model;
  const outer = elementChildren(document.root)[0];
  const inner = elementChildren(outer).find((child) => child.name === "comment");
  const outerComment = model.metadata[0];

  assert.equal(outerComment.children.length, 1);
  assert.equal(outerComment.children[0].kind, "comment");
  assert.equal(outerComment.children[0].text, "inner");
  assert.deepEqual(outerComment.children[0].location, inner.location);
  assert.deepEqual(
    outerComment.content
      .filter((item) => item.kind === "element")
      .map((item) => [item.name, item.location]),
    elementChildren(outer).map((child) => [child.name, child.location]),
  );
  assert.deepEqual(
    outerComment.children[0].content
      .filter((item) => item.kind === "element")
      .map((item) => [item.name, item.location]),
    elementChildren(inner).map((child) => [child.name, child.location]),
  );
  assert.equal(
    outerComment.content.find((item) => item.kind === "element" && item.name === "comment")
      .location.line,
    outerComment.children[0].location.line,
  );
});

test("attributes metadata to the owning step, scope, input, and output", () => {
  const model = assertTransformed(`<workflow>
    <input name="n"><comment text="input-meta"><![CDATA[1]]></comment></input>
    <step id="s" src="./s.ts">
      <comment text="step-meta" />
      <input name="x"><comment text="step-input-meta"><![CDATA[input.n]]></comment></input>
    </step>
    <scope id="g">
      <comment text="scope-meta" />
      <step id="inner" src="./i.ts" />
      <output name="out"><comment text="scope-output-meta"><![CDATA[nodes.inner]]></comment></output>
    </scope>
    <output><comment text="workflow-output-meta"><![CDATA[nodes.g]]></comment></output>
  </workflow>`);

  assert.equal("metadata" in model, false);
  assert.equal(model.inputs[0].metadata[0].text, "input-meta");
  assert.equal(model.children[0].metadata[0].text, "step-meta");
  assert.equal(model.children[0].inputs[0].metadata[0].text, "step-input-meta");
  assert.equal(model.children[1].metadata[0].text, "scope-meta");
  assert.equal("metadata" in model.children[1].children[0], false);
  assert.equal(model.children[1].outputs[0].metadata[0].text, "scope-output-meta");
  assert.equal(model.outputs[0].metadata[0].text, "workflow-output-meta");
});

test("preserves metadata source locations", () => {
  const document = parseXml(`<workflow>
  <description>note</description>
  <comment text="wrap"><step id="calc" src="./calc.ts" /></comment>
</workflow>`);
  const result = transformWorkflow(document, "located.xml");
  assert.equal(result.ok, true);

  const description = document.root.children.find(
    (child) => child.type === "element" && child.name === "description",
  );
  const comment = document.root.children.find(
    (child) => child.type === "element" && child.name === "comment",
  );
  assert.deepEqual(result.model.metadata[0].location, description.location);
  assert.deepEqual(result.model.metadata[1].location, comment.location);
});

test("keeps executable child index paths unchanged", () => {
  const plain = assertTransformed(`<workflow>
    <step id="a" src="./a.ts" />
    <scope id="group">
      <step id="b" src="./b.ts" />
    </scope>
  </workflow>`);
  const annotated = assertTransformed(`<workflow>
    <description>note</description>
    <comment text="first"><step id="a" src="./a.ts" /></comment>
    <scope id="group">
      <comment text="inner"><step id="b" src="./b.ts" /></comment>
    </scope>
  </workflow>`);

  assert.deepEqual(
    generateFunctionModules(plain).modules.map((module) => module.path),
    generateFunctionModules(annotated).modules.map((module) => module.path),
  );
});

test("keeps generated module filenames unchanged", () => {
  const plain = assertTransformed(`<workflow>
    <step id="a"><![CDATA[export default function () { return 1; }]]></step>
    <scope id="group">
      <step id="b"><![CDATA[export default function () { return 2; }]]></step>
    </scope>
  </workflow>`);
  const annotated = assertTransformed(`<workflow>
    <description>note</description>
    <comment text="wrap">
      <step id="a"><![CDATA[export default function () { return 1; }]]></step>
      <scope id="group">
        <step id="b"><![CDATA[export default function () { return 2; }]]></step>
      </scope>
    </comment>
  </workflow>`);

  assert.deepEqual(
    generateFunctionModules(plain).modules.map((module) => module.filePath),
    ["nodes/0.mjs", "nodes/1/0.mjs"],
  );
  assert.deepEqual(
    generateFunctionModules(annotated).modules.map((module) => module.filePath),
    generateFunctionModules(plain).modules.map((module) => module.filePath),
  );
});

test("runs annotated and plain workflows to the same result", async () => {
  await mkdir(join(process.cwd(), ".workflow"), { recursive: true });
  const sourceDirectory = await mkdtemp(
    join(process.cwd(), ".workflow", "orcell-metadata-src-"),
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-metadata-out-"));

  try {
    const plainPath = join(sourceDirectory, "plain.xml");
    const annotatedPath = join(sourceDirectory, "annotated.xml");
    await writeFile(
      plainPath,
      `<workflow>
        <input name="price"><![CDATA[10]]></input>
        <step id="calc">
          <input name="price"><![CDATA[input.price]]></input>
          <![CDATA[export default function (input) { return input.price * 0.9; }]]>
        </step>
        <output><![CDATA[nodes.calc]]></output>
      </workflow>`,
    );
    await writeFile(
      annotatedPath,
      `<workflow>
        <description>discount workflow</description>
        <comment text="inputs">
          <input name="price"><![CDATA[10]]></input>
        </comment>
        <comment text="calc">
          <step id="calc">
            <input name="price"><![CDATA[input.price]]></input>
            <comment text="body"><![CDATA[export default function (input) { return input.price * 0.9; }]]></comment>
          </step>
        </comment>
        <output><![CDATA[nodes.calc]]></output>
      </workflow>`,
    );

    const plain = await buildWorkflow(plainPath, outputDirectory);
    const annotated = await buildWorkflow(annotatedPath, outputDirectory);
    assert.equal(await runWorkflow(plain.entryPath), 9);
    assert.equal(
      await runWorkflow(annotated.entryPath),
      await runWorkflow(plain.entryPath),
    );
  } finally {
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
  }
});

test("does not confuse XML comments with comment elements", () => {
  const model = assertTransformed(
    `<workflow><input name="expr">foo<!-- ignored -->bar</input></workflow>`,
  );
  assert.equal(model.inputs[0].expression, "foobar");
  assert.equal("metadata" in model.inputs[0], false);

  const annotated = assertTransformed(
    `<workflow><input name="expr">foo<comment text="keep"><![CDATA[bar]]></comment></input></workflow>`,
  );
  assert.equal(annotated.inputs[0].expression, "foobar");
  assert.equal(annotated.inputs[0].metadata[0].kind, "comment");
});

test("rejects comment-start and comment-end", () => {
  assertInvalid(
    `<workflow><comment-start text="x" />${INLINE_STEP}<comment-end /></workflow>`,
    ["unknown-element"],
  );
  assertInvalid(
    `<workflow><comment text="wrap"><comment-start /></comment>${INLINE_STEP}</workflow>`,
    ["unknown-element"],
  );
});

test("rejects comment as the document root", () => {
  assertInvalid(`<comment text="root">${INLINE_STEP}</comment>`, [
    "root-not-workflow",
  ]);
});

test("rejects description attributes", () => {
  assertInvalid(
    `<workflow><description id="x">note</description>${INLINE_STEP}</workflow>`,
    ["unknown-attribute"],
  );
});

test("does not add metadata to workflows that have none", () => {
  const model = stripLocations(assertTransformed("<workflow />", "empty.xml"));
  assert.deepEqual(model, {
    kind: "workflow",
    sourcePath: "empty.xml",
    inputs: [],
    children: [],
    outputs: [],
  });
});

test("does not modify the original XmlDocument when metadata is present", () => {
  const document = parseXml(
    `<workflow><comment text="wrap">${INLINE_STEP}</comment></workflow>`,
  );
  const before = structuredClone(document);
  const result = transformWorkflow(document, "meta.xml");
  assert.equal(result.ok, true);
  assert.deepEqual(document, before);
});

test("does not treat CDATA tag strings as comment elements", () => {
  const model = assertTransformed(
    `<workflow><input name="expr"><![CDATA["<comment text='x'>1</comment>"]]></input></workflow>`,
  );
  assert.equal(model.inputs[0].expression, `"<comment text='x'>1</comment>"`);
  assert.equal("metadata" in model.inputs[0], false);
});
