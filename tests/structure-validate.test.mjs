import { test } from "node:test";
import assert from "node:assert/strict";
import { parseXml } from "../dist/xml-parse.js";
import { validateWorkflowStructure } from "../dist/structure-validate.js";

const COMPLETE_EXAMPLE = `<workflow>
  <input name="number">
    <![CDATA[10]]>
  </input>

  <step id="prepare">
    <input name="number">
      <![CDATA[input.number]]>
    </input>

    <![CDATA[
      export default function (input) {
        return input.number * 2;
      }
    ]]>
  </step>

  <scope id="process">
    <input name="number">
      <![CDATA[nodes.prepare]]>
    </input>

    <step id="calculate" src="./calculate.ts">
      <input name="number">
        <![CDATA[input.number]]>
      </input>
    </step>

    <output>
      <![CDATA[nodes.calculate]]>
    </output>
  </scope>

  <output>
    <![CDATA[nodes.process]]>
  </output>
</workflow>`;

function validate(xml) {
  return validateWorkflowStructure(parseXml(xml));
}

function codes(result) {
  return result.issues.map((issue) => issue.code);
}

function assertValid(xml) {
  const result = validate(xml);
  assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
  assert.deepEqual(result.issues, []);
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

test("accepts the complete workflow example", () => {
  assertValid(COMPLETE_EXAMPLE);
});

test("accepts an empty workflow", () => {
  assertValid("<workflow />");
  assertValid("<workflow></workflow>");
});

test("accepts anonymous executable nodes and optional ids", () => {
  assertValid(`<workflow>
    <step src="./a.ts" />
    <scope>
      <step>
        <![CDATA[export default function () { return 1; }]]>
      </step>
    </scope>
  </workflow>`);
});

test("allows the same node id in different containers", () => {
  assertValid(`<workflow>
    <step id="calculate" src="./a.ts" />
    <scope id="process">
      <step id="calculate" src="./b.ts" />
    </scope>
  </workflow>`);
});

test("allows input and output in any legal container position", () => {
  assertValid(`<workflow>
    <output><![CDATA[nodes.prepare]]></output>
    <step id="prepare" src="./prepare.ts" />
    <input name="number"><![CDATA[1]]></input>
  </workflow>`);
});

test("accepts a step with only a src attribute", () => {
  assertValid(`<workflow><step src="./process.ts" /></workflow>`);
});

test("accepts a step with only inline function source", () => {
  assertValid(`<workflow>
    <step>
      <![CDATA[
        export default function (input) {
          return input.value;
        }
      ]]>
    </step>
  </workflow>`);
});

test("does not treat formatting whitespace as inline step source", () => {
  assertValid(`<workflow>
    <step src="./process.ts">
    </step>
  </workflow>`);
});

test("accepts caller-provided input with no expression", () => {
  assertValid(`<workflow><input name="number" /></workflow>`);
  assertValid(`<workflow><input name="number"></input></workflow>`);
});

test("accepts a single unnamed output", () => {
  assertValid(`<workflow>
    <step id="calculate" src="./calculate.ts" />
    <output><![CDATA[nodes.calculate]]></output>
  </workflow>`);
});

test("accepts multiple named outputs", () => {
  assertValid(`<workflow>
    <step id="calculate" src="./calculate.ts" />
    <output name="total"><![CDATA[nodes.calculate]]></output>
    <output name="status"><![CDATA["done"]]></output>
  </workflow>`);
});

test("accepts nested scopes and comments", () => {
  assertValid(`<workflow>
    <!-- start -->
    <scope id="outer">
      <scope>
        <step src="./inner.ts" />
      </scope>
    </scope>
  </workflow>`);
});

test("rejects a root element other than workflow", () => {
  assertInvalid("<wf></wf>", ["root-not-workflow"]);
  assertInvalid("<Workflow></Workflow>", ["root-not-workflow"]);
  assertInvalid("<scope></scope>", ["root-not-workflow"]);
});

test("rejects attributes on workflow", () => {
  assertInvalid(`<workflow id="main"></workflow>`, ["workflow-attribute"]);
  assertInvalid(`<workflow name="main"></workflow>`, ["workflow-attribute"]);
});

test("rejects nested workflow elements", () => {
  assertInvalid(
    `<workflow><workflow></workflow></workflow>`,
    ["nested-workflow"],
  );
  assertInvalid(
    `<workflow><scope><workflow></workflow></scope></workflow>`,
    ["nested-workflow"],
  );
});

test("rejects unknown elements", () => {
  assertInvalid(`<workflow><parallel /></workflow>`, ["unknown-element"]);
  assertInvalid(
    `<workflow><step src="./a.ts"><from /></step></workflow>`,
    ["unknown-element"],
  );
});

test("rejects unknown attributes", () => {
  assertInvalid(
    `<workflow><scope name="process"></scope></workflow>`,
    ["unknown-attribute"],
  );
  assertInvalid(
    `<workflow><step id="a" src="./a.ts" timeout="1" /></workflow>`,
    ["unknown-attribute"],
  );
  assertInvalid(
    `<workflow><input name="n" from="x" /></workflow>`,
    ["unknown-attribute"],
  );
  assertInvalid(
    `<workflow><output value="1"><![CDATA[1]]></output></workflow>`,
    ["unknown-attribute"],
  );
});

test("rejects illegal parent-child relationships", () => {
  assertInvalid(
    `<workflow><step src="./a.ts"><scope /></step></workflow>`,
    ["illegal-child"],
  );
  assertInvalid(
    `<workflow><step src="./a.ts"><step src="./b.ts" /></step></workflow>`,
    ["illegal-child"],
  );
  assertInvalid(
    `<workflow><step src="./a.ts"><output><![CDATA[1]]></output></step></workflow>`,
    ["illegal-child"],
  );
  assertInvalid(
    `<workflow><input name="n"><step src="./a.ts" /></input></workflow>`,
    ["illegal-child"],
  );
  assertInvalid(
    `<workflow><output><input name="n" /></output></workflow>`,
    ["illegal-child", "missing-output-expression"],
  );
});

test("rejects duplicate executable ids in the same container", () => {
  assertInvalid(
    `<workflow>
      <step id="same" src="./a.ts" />
      <scope id="same"></scope>
    </workflow>`,
    ["duplicate-node-id"],
  );
  assertInvalid(
    `<workflow>
      <scope id="outer">
        <step id="same" src="./a.ts" />
        <step id="same" src="./b.ts" />
      </scope>
    </workflow>`,
    ["duplicate-node-id"],
  );
});

test("rejects duplicate input names on the same owner", () => {
  assertInvalid(
    `<workflow>
      <input name="number" />
      <input name="number"><![CDATA[1]]></input>
    </workflow>`,
    ["duplicate-input-name"],
  );
  assertInvalid(
    `<workflow>
      <scope>
        <input name="number" />
        <input name="number" />
      </scope>
    </workflow>`,
    ["duplicate-input-name"],
  );
  assertInvalid(
    `<workflow>
      <step src="./a.ts">
        <input name="number" />
        <input name="number" />
      </step>
    </workflow>`,
    ["duplicate-input-name"],
  );
});

test("allows the same input name on different owners", () => {
  assertValid(`<workflow>
    <input name="number" />
    <step src="./a.ts">
      <input name="number"><![CDATA[input.number]]></input>
    </step>
  </workflow>`);
});

test("rejects input without a name", () => {
  assertInvalid(`<workflow><input /></workflow>`, ["missing-input-name"]);
});

test("rejects a step that has neither src nor inline source", () => {
  assertInvalid(`<workflow><step /></workflow>`, ["missing-step-source"]);
  assertInvalid(
    `<workflow><step>
      <input name="number"><![CDATA[1]]></input>
    </step></workflow>`,
    ["missing-step-source"],
  );
  assertInvalid(
    `<workflow><step>
      
    </step></workflow>`,
    ["missing-step-source"],
  );
});

test("rejects a step that has both src and inline source", () => {
  assertInvalid(
    `<workflow>
      <step src="./process.ts">
        <![CDATA[export default function () { return 1; }]]>
      </step>
    </workflow>`,
    ["conflicting-step-source"],
  );
});

test("rejects output without expression source", () => {
  assertInvalid(`<workflow><output /></workflow>`, ["missing-output-expression"]);
  assertInvalid(
    `<workflow><output>
      
    </output></workflow>`,
    ["missing-output-expression"],
  );
});

test("rejects more than one unnamed output", () => {
  assertInvalid(
    `<workflow>
      <output><![CDATA[1]]></output>
      <output><![CDATA[2]]></output>
    </workflow>`,
    ["multiple-unnamed-outputs"],
  );
});

test("rejects mixed named and unnamed outputs", () => {
  assertInvalid(
    `<workflow>
      <output><![CDATA[1]]></output>
      <output name="status"><![CDATA["done"]]></output>
    </workflow>`,
    ["mixed-outputs"],
  );
});

test("rejects duplicate output names", () => {
  assertInvalid(
    `<workflow>
      <output name="total"><![CDATA[1]]></output>
      <output name="total"><![CDATA[2]]></output>
    </workflow>`,
    ["duplicate-output-name"],
  );
});

test("rejects unexpected character data in a container", () => {
  assertInvalid(
    `<workflow>not-a-child</workflow>`,
    ["unexpected-text"],
  );
});

test("rejects empty or whitespace-only id, name, and src values", () => {
  assertInvalid(`<workflow><step src="" /></workflow>`, ["empty-attribute-value"]);
  assertInvalid(`<workflow><step src="   " /></workflow>`, ["empty-attribute-value"]);
  assertInvalid(
    `<workflow><step id="" src="./a.ts" /></workflow>`,
    ["empty-attribute-value"],
  );
  assertInvalid(
    `<workflow><scope id="  "></scope></workflow>`,
    ["empty-attribute-value"],
  );
  assertInvalid(`<workflow><input name="" /></workflow>`, ["empty-attribute-value"]);
  assertInvalid(
    `<workflow><input name=" \t " /></workflow>`,
    ["empty-attribute-value"],
  );
  assertInvalid(
    `<workflow><output name=""><![CDATA[1]]></output></workflow>`,
    ["empty-attribute-value"],
  );
});

test("keeps missing ids and anonymous outputs valid", () => {
  assertValid(`<workflow><step src="./a.ts" /></workflow>`);
  assertValid(`<workflow><scope></scope></workflow>`);
  assertValid(`<workflow><output><![CDATA[1]]></output></workflow>`);
});

test("does not treat an explicit empty output name as anonymous", () => {
  const result = validate(
    `<workflow>
      <output name=""><![CDATA[1]]></output>
      <output><![CDATA[2]]></output>
    </workflow>`,
  );
  assert.equal(result.ok, false);
  assert.equal(codes(result).includes("empty-attribute-value"), true);
  assert.equal(codes(result).includes("mixed-outputs"), true);
});

test("preserves non-empty attribute values exactly", () => {
  const document = parseXml(
    `<workflow><step id=" prepare " src=" ./a.ts " /></workflow>`,
  );
  const result = validateWorkflowStructure(document);
  assert.equal(result.ok, true);
  const step = document.root.children.find(
    (child) => child.type === "element" && child.name === "step",
  );
  assert.equal(
    step.attributes.find((attribute) => attribute.name === "id")?.value,
    " prepare ",
  );
  assert.equal(
    step.attributes.find((attribute) => attribute.name === "src")?.value,
    " ./a.ts ",
  );
});

test("treats blank text and CDATA as absent source", () => {
  assertValid(`<workflow><input name="n"><![CDATA[   ]]></input></workflow>`);
  assertValid(`<workflow><input name="n">   </input></workflow>`);
  assertInvalid(
    `<workflow><output><![CDATA[   ]]></output></workflow>`,
    ["missing-output-expression"],
  );
  assertInvalid(
    `<workflow><step><![CDATA[   ]]></step></workflow>`,
    ["missing-step-source"],
  );
  assertValid(
    `<workflow><step src="./a.ts"><![CDATA[   ]]></step></workflow>`,
  );
});

test("does not treat comments or input children as step inline source", () => {
  assertInvalid(
    `<workflow><step><!-- not source --></step></workflow>`,
    ["missing-step-source"],
  );
  assertInvalid(
    `<workflow>
      <step>
        <input name="n"><![CDATA[1]]></input>
      </step>
    </workflow>`,
    ["missing-step-source"],
  );
});

test("preserves original source text while checking blankness", () => {
  const document = parseXml(
    `<workflow><output><![CDATA[  nodes.calculate  ]]></output></workflow>`,
  );
  const result = validateWorkflowStructure(document);
  assert.equal(result.ok, true);
  const output = document.root.children.find(
    (child) => child.type === "element" && child.name === "output",
  );
  assert.equal(
    output.children.find((child) => child.type === "cdata")?.value,
    "  nodes.calculate  ",
  );
});

test("rejects DOCTYPE and processing instructions", () => {
  assertInvalid(`<!DOCTYPE workflow><workflow/>`, ["unsupported-doctype"]);
  assertInvalid(`<?pi before?><workflow/>`, [
    "unsupported-processing-instruction",
  ]);
  assertInvalid(`<workflow/><?pi after?>`, [
    "unsupported-processing-instruction",
  ]);
  assertInvalid(`<workflow><?pi inside?></workflow>`, [
    "unsupported-processing-instruction",
  ]);
  assertInvalid(
    `<workflow><step src="./a.ts"><?pi step?></step></workflow>`,
    ["unsupported-processing-instruction"],
  );
  assertInvalid(
    `<workflow><input name="n"><?pi input?><![CDATA[1]]></input></workflow>`,
    ["unsupported-processing-instruction"],
  );
  assertInvalid(
    `<workflow><output><?pi output?><![CDATA[1]]></output></workflow>`,
    ["unsupported-processing-instruction"],
  );
});

test("accepts XML declaration and comments", () => {
  assertValid(`<?xml version="1.0"?>
<!-- before -->
<workflow>
  <!-- inside -->
  <step src="./a.ts" />
</workflow>`);
});

test("preserves expression source during validation", () => {
  const document = parseXml(`<workflow>
    <input name="expr">before<![CDATA[ nodes.calculate ]]>after</input>
    <output><![CDATA[nodes.calculate]]></output>
  </workflow>`);
  const result = validateWorkflowStructure(document);
  assert.equal(result.ok, true);

  const input = document.root.children.find(
    (child) => child.type === "element" && child.name === "input",
  );
  assert.deepEqual(
    input.children.map((child) => [child.type, child.value]),
    [
      ["text", "before"],
      ["cdata", " nodes.calculate "],
      ["text", "after"],
    ],
  );
});
