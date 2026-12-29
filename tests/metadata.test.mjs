import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkflow, runWorkflow, validateWorkflow } from "orcell";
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

test("accepts comment disabled true or false and defaults to false", () => {
  assertValid(
    `<workflow><comment text="note" disabled="false">${INLINE_STEP}</comment></workflow>`,
  );
  assertValid(
    `<workflow><comment text="note" disabled="true"><parallel /></comment>${INLINE_STEP}</workflow>`,
  );
  const enabled = assertTransformed(
    `<workflow><comment text="note">${INLINE_STEP}</comment></workflow>`,
  );
  assert.equal("disabled" in enabled.metadata[0], false);
  assert.equal(enabled.children[0].id, "calc");
  const explicitFalse = assertTransformed(
    `<workflow><comment text="note" disabled="false">${INLINE_STEP}</comment></workflow>`,
  );
  assert.equal("disabled" in explicitFalse.metadata[0], false);
  assert.equal(explicitFalse.children[0].id, "calc");
});

test("rejects comment disabled values other than true or false", () => {
  for (const value of ["", "TRUE", "False", "1", "yes", " true"]) {
    assertInvalid(
      `<workflow><comment text="note" disabled="${value}">${INLINE_STEP}</comment></workflow>`,
      ["invalid-comment-disabled"],
    );
  }
});

test("disabled comments omit nested content and cannot be re-enabled", () => {
  const model = assertTransformed(`<workflow>
    <comment text="parked" disabled="true">
      <comment text="inner" disabled="false">${INLINE_STEP}</comment>
      <step id="hidden" src="./hidden.ts" />
    </comment>
    ${INLINE_STEP}
  </workflow>`);
  assert.equal(model.metadata[0].disabled, true);
  assert.equal(model.metadata[0].text, "parked");
  assert.equal(model.metadata[0].children[0].text, "inner");
  assert.equal("disabled" in model.metadata[0].children[0], false);
  assert.deepEqual(
    model.children.map((child) => child.id),
    ["calc"],
  );
});

test("disabled comments may sit inside input, output, step, and scope", () => {
  const model = assertTransformed(`<workflow>
    <input name="price"><![CDATA[input.price]]><comment text="off" disabled="true"><![CDATA[ * 0.9]]></comment></input>
    <step id="calc"><comment text="step-off" disabled="true"><input name="skip" /></comment><![CDATA[export default function () { return 1; }]]><comment text="body-off" disabled="true"><![CDATA[ this is not source ]]></comment></step>
    <scope id="group">
      <comment text="scope-off" disabled="true">
        <step id="hidden" src="./hidden.ts" />
        <output><![CDATA[1 +]]></output>
      </comment>
      <step id="inner" src="./inner.ts" />
      <output name="out"><![CDATA[nodes.inner]]><comment text="out-off" disabled="true"><![CDATA[ + 1]]></comment></output>
    </scope>
    <output><![CDATA[nodes.calc]]><comment text="wf-off" disabled="true"><![CDATA[ + 1]]></comment></output>
  </workflow>`);
  assert.equal(model.inputs[0].expression, "input.price");
  assert.equal(model.inputs[0].metadata[0].disabled, true);
  assert.equal(model.children[0].inputs.length, 0);
  assert.equal(model.children[0].source.code, "export default function () { return 1; }");
  assert.equal(model.children[0].metadata[0].text, "step-off");
  assert.equal(model.children[1].children.length, 1);
  assert.equal(model.children[1].children[0].id, "inner");
  assert.equal(model.children[1].outputs[0].expression, "nodes.inner");
  assert.equal(model.outputs[0].expression, "nodes.calc");
});

test("disabled content skips inner structure and expression checks", () => {
  assertValid(`<workflow>
    <comment text="parked" disabled="true">
      <step />
      <workflow />
      <parallel />
      <comment><step /></comment>
    </comment>
    ${INLINE_STEP}
  </workflow>`);
  assertValid(
    `<workflow><input name="n"><![CDATA[1]]><comment text="off" disabled="true">1 +</comment></input>${INLINE_STEP}</workflow>`,
  );
  assertValid(
    `<workflow><output><![CDATA[1]]><comment text="off" disabled="true">1 +</comment></output></workflow>`,
  );
  assertValid(
    `<workflow><step id="calc"><![CDATA[export default function () { return 1; }]]><comment text="off" disabled="true">export default (</comment></step></workflow>`,
  );
});

test("remaining structure still validates after disabled content is removed", () => {
  assertInvalid(
    `<workflow>
      <comment text="parked" disabled="true"><step id="calc" src="./a.ts" /></comment>
      <step />
    </workflow>`,
    ["missing-step-source"],
  );
  assertInvalid(
    `<workflow>
      <step id="calc">
        <comment text="off" disabled="true"><![CDATA[export default function () { return 1; }]]></comment>
      </step>
    </workflow>`,
    ["missing-step-source"],
  );
  assertInvalid(
    `<workflow>
      <output><comment text="off" disabled="true"><![CDATA[1]]></comment></output>
    </workflow>`,
    ["missing-output-expression"],
  );
  const model = assertTransformed(`<workflow>
    <comment text="one"><step id="calc" src="./a.ts" /></comment>
    <comment text="two" disabled="true"><step id="calc" src="./b.ts" /></comment>
  </workflow>`);
  assert.equal(model.children.length, 1);
  assert.equal(model.children[0].id, "calc");
});

test("disabled content must still be well-formed XML", () => {
  assert.throws(
    () => parseXml(`<workflow><comment text="off" disabled="true"><step></comment>${INLINE_STEP}</workflow>`),
    /./,
  );
});

test("validate skips expressions and inline syntax inside disabled comments", async () => {
  await mkdir(join(process.cwd(), ".workflow"), { recursive: true });
  const sourceDirectory = await mkdtemp(
    join(process.cwd(), ".workflow", "orcell-disabled-validate-"),
  );

  try {
    const workflowPath = join(sourceDirectory, "disabled-validate.xml");
    await writeFile(
      workflowPath,
      `<workflow>
        <input name="n"><![CDATA[1]]><comment text="off" disabled="true">1 +</comment></input>
        <step id="calc"><![CDATA[export default function () { return 1; }]]><comment text="off" disabled="true">export default (</comment></step>
        <output><![CDATA[nodes.calc]]><comment text="off" disabled="true">1 +</comment></output>
      </workflow>`,
    );
    await validateWorkflow(workflowPath);
  } finally {
    await rm(sourceDirectory, { recursive: true, force: true });
  }
});

test("preserves disabled comment content and explanatory text in metadata", () => {
  const xml = `<workflow>
    <comment type="intent" text="skip draft">
      <comment text="parked" disabled="true">prefix<![CDATA[<step />]]><!-- note --><parallel id="draft" /></comment>
    </comment>
    ${INLINE_STEP}
  </workflow>`;
  const document = parseXml(xml);
  const model = transformWorkflow(document, "workflow.xml").model;
  const parkedElement = elementChildren(
    elementChildren(document.root)[0],
  ).find((child) => child.name === "comment");
  const parked = model.metadata[0].children[0];
  assert.equal(parked.kind, "comment");
  assert.equal(parked.text, "parked");
  assert.equal(parked.disabled, true);
  assert.deepEqual(
    parked.content.map((child) =>
      child.type === "element" ? `element:${child.name}` : child.type,
    ),
    ["text", "cdata", "comment", "element:parallel"],
  );
  assert.equal(parked.content[0].value, "prefix");
  assert.equal(parked.content[1].value, "<step />");
  assert.equal(parked.content[2].value, " note ");
  assert.equal(parked.content[3].attributes[0].name, "id");
  assert.equal(parked.content[3].attributes[0].value, "draft");
  assert.deepEqual(
    parked.content.map((child) => child.location),
    parkedElement.children.map((child) => child.location),
  );
  assert.equal(model.children[0].id, "calc");
});

test("saves the full XML structure of disabled content in metadata", () => {
  const xml = `<workflow>
    <comment text="parked" disabled="true">
      prefix
      <![CDATA[<kept>]]>
      <!-- note -->
      <?park value?>
      <step id="hidden" src="./hidden.ts">
        <input name="n"><![CDATA[1 +]]></input>
      </step>
    </comment>
    ${INLINE_STEP}
  </workflow>`;
  const document = parseXml(xml);
  const before = structuredClone(document);
  const result = transformWorkflow(document, "workflow.xml");
  assert.equal(result.ok, true, JSON.stringify(result, null, 2));
  assert.deepEqual(document, before);

  const parkedElement = elementChildren(document.root).find(
    (child) => child.name === "comment",
  );
  const parked = result.model.metadata[0];
  const hidden = parked.content.find(
    (child) => child.type === "element" && child.name === "step",
  );
  const sourceHidden = parkedElement.children.find(
    (child) => child.type === "element" && child.name === "step",
  );

  assert.equal(parked.disabled, true);
  assert.equal(parked.text, "parked");
  assert.deepEqual(
    parked.content.map((child) => child.type),
    parkedElement.children.map((child) => child.type),
  );
  assert.equal(
    parked.content.some((child) => child.type === "processing-instruction"),
    true,
  );
  assert.equal(hidden.attributes[0].name, "id");
  assert.equal(hidden.attributes[0].value, "hidden");
  assert.equal(hidden.attributes[1].name, "src");
  assert.equal(hidden.attributes[1].value, "./hidden.ts");
  assert.deepEqual(hidden.location, sourceHidden.location);
  assert.deepEqual(hidden.attributes[0].location, sourceHidden.attributes[0].location);
  assert.equal(hidden.children.some((child) => child.type === "element" && child.name === "input"), true);
  assert.equal(result.model.children[0].id, "calc");
});

test("skips processing instructions inside disabled content and still rejects them elsewhere", () => {
  assertValid(`<workflow>
    <comment text="parked" disabled="true"><?pi parked?><step src="./a.ts"><?pi nested?></step></comment>
    ${INLINE_STEP}
  </workflow>`);
  assertValid(`<workflow>
    <comment text="outer">
      <comment text="inner" disabled="true"><?pi inner?></comment>
    </comment>
    ${INLINE_STEP}
  </workflow>`);
  assertInvalid(`<!DOCTYPE workflow><workflow>
    <comment text="parked" disabled="true"><?pi parked?></comment>
    ${INLINE_STEP}
  </workflow>`, ["unsupported-doctype"]);
  assertInvalid(`<?pi before?><workflow>
    <comment text="parked" disabled="true"><?pi parked?></comment>
  </workflow>`, ["unsupported-processing-instruction"]);
  assertInvalid(`<workflow><?pi outside?><comment text="parked" disabled="true"><?pi parked?></comment></workflow>`, [
    "unsupported-processing-instruction",
  ]);
  assertInvalid(
    `<workflow><comment text="enabled"><?pi enabled?></comment>${INLINE_STEP}</workflow>`,
    ["unsupported-processing-instruction"],
  );
  assert.throws(
    () => parseXml(`<workflow><comment text="off" disabled="true"><?pi</comment>${INLINE_STEP}</workflow>`),
    /./,
  );
});

test("disabled comments do not generate or execute omitted nodes", async () => {
  await mkdir(join(process.cwd(), ".workflow"), { recursive: true });
  const sourceDirectory = await mkdtemp(
    join(process.cwd(), ".workflow", "orcell-disabled-src-"),
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-disabled-out-"));

  try {
    const workflowPath = join(sourceDirectory, "disabled.xml");
    await writeFile(
      workflowPath,
      `<workflow>
        <comment text="parked" disabled="true">
          <step id="hidden"><![CDATA[export default function () { throw new Error("ran"); }]]></step>
        </comment>
        <step id="calc"><![CDATA[export default function () { return 4; }]]></step>
        <output><![CDATA[nodes.calc]]></output>
      </workflow>`,
    );

    const built = await buildWorkflow(workflowPath, outputDirectory);
    const modules = generateFunctionModules(
      assertTransformed(
        `<workflow>
          <comment text="parked" disabled="true">
            <step id="hidden"><![CDATA[export default function () { throw new Error("ran"); }]]></step>
          </comment>
          <step id="calc"><![CDATA[export default function () { return 4; }]]></step>
          <output><![CDATA[nodes.calc]]></output>
        </workflow>`,
      ),
    );
    assert.deepEqual(
      modules.modules.map((module) => module.filePath),
      ["nodes/0.mjs"],
    );
    assert.equal(await runWorkflow(built.entryPath), 4);
  } finally {
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
  }
});
