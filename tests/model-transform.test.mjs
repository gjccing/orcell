import { test } from "node:test";
import assert from "node:assert/strict";
import { parseXml } from "../dist/language/xml.js";
import { validateWorkflowStructure } from "../dist/language/semantics.js";
import { transformWorkflow } from "../dist/language/transform.js";

const COMPLETE_EXAMPLE = `<workflow>
  <input name="number">
    <![CDATA[10]]>
  </input>

  <step id="prepare" src="./prepare.mjs">
    <input name="number">
      <![CDATA[input.number]]>
    </input>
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

function directSource(element) {
  return element.children
    .filter((child) => child.type === "text" || child.type === "cdata")
    .map((child) => child.value)
    .join("");
}

function findElement(node, name) {
  return node.children.find(
    (child) => child.type === "element" && child.name === name,
  );
}

test("transforms a complete workflow into the core model", () => {
  const document = parseXml(COMPLETE_EXAMPLE);
  const result = transformWorkflow(document, "calculate.xml");
  assert.equal(result.ok, true);

  const model = stripLocations(result.model);
  assert.equal(model.kind, "workflow");
  assert.equal(model.sourcePath, "calculate.xml");
  assert.equal("id" in model, false);
  assert.equal(model.inputs.length, 1);
  assert.equal(model.inputs[0].name, "number");
  assert.equal(model.inputs[0].expression, directSource(findElement(document.root, "input")));
  assert.deepEqual(
    model.children.map((child) => [child.kind, child.id ?? null]),
    [
      ["step", "prepare"],
      ["scope", "process"],
    ],
  );

  const prepare = model.children[0];
  assert.deepEqual(prepare.source, { kind: "external", src: "./prepare.mjs" });
  assert.equal(prepare.inputs[0].name, "number");

  const process = model.children[1];
  assert.equal(process.kind, "scope");
  assert.equal(process.children[0].id, "calculate");
  assert.deepEqual(process.children[0].source, {
    kind: "external",
    src: "./calculate.ts",
  });
  assert.equal(process.outputs[0].expression.includes("nodes.calculate"), true);
  assert.equal("name" in process.outputs[0], false);
  assert.equal(model.outputs[0].expression.includes("nodes.process"), true);
});

test("transforms an empty workflow", () => {
  const model = stripLocations(assertTransformed("<workflow />", "empty.xml"));
  assert.deepEqual(model, {
    kind: "workflow",
    sourcePath: "empty.xml",
    inputs: [],
    children: [],
    outputs: [],
  });
});

test("transforms nested scopes and preserves container hierarchy", () => {
  const model = stripLocations(
    assertTransformed(`<workflow>
      <scope id="outer">
        <scope id="inner">
          <step id="calculate" src="./calculate.ts" />
        </scope>
      </scope>
    </workflow>`),
  );

  assert.equal(model.children[0].kind, "scope");
  assert.equal(model.children[0].id, "outer");
  assert.equal(model.children[0].children[0].kind, "scope");
  assert.equal(model.children[0].children[0].id, "inner");
  assert.equal(model.children[0].children[0].children[0].id, "calculate");
  assert.equal("parent" in model.children[0], false);
});

test("transforms an external step source", () => {
  const model = stripLocations(
    assertTransformed(`<workflow><step id="load" src="./load.ts" /></workflow>`),
  );
  assert.deepEqual(model.children[0].source, {
    kind: "external",
    src: "./load.ts",
  });
});

test("rejects inline step source during transformation", () => {
  const result = transform(`<workflow><step src="./calculate.mjs"><![CDATA[export default () => 1]]></step></workflow>`);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some(issue => issue.code === "unexpected-text"));
  assert.equal("model" in result, false);
});

test("omits missing node ids instead of generating new ones", () => {
  const model = stripLocations(
    assertTransformed(`<workflow>
      <step src="./a.ts" />
      <scope>
        <step src="./b.ts" />
      </scope>
    </workflow>`),
  );
  assert.equal("id" in model.children[0], false);
  assert.equal("id" in model.children[1], false);
  assert.equal("id" in model.children[1].children[0], false);
});

test("allows the same id in different scopes", () => {
  const model = stripLocations(
    assertTransformed(`<workflow>
      <step id="calculate" src="./a.ts" />
      <scope id="process">
        <step id="calculate" src="./b.ts" />
      </scope>
    </workflow>`),
  );
  assert.equal(model.children[0].id, "calculate");
  assert.equal(model.children[1].children[0].id, "calculate");
});

test("separates inputs and outputs from executable children", () => {
  const model = stripLocations(
    assertTransformed(`<workflow>
      <output><![CDATA[nodes.b]]></output>
      <step id="a" src="./a.ts" />
      <input name="number"><![CDATA[1]]></input>
      <scope id="b" />
    </workflow>`),
  );

  assert.deepEqual(
    model.inputs.map((input) => input.name),
    ["number"],
  );
  assert.deepEqual(
    model.children.map((child) => child.id),
    ["a", "b"],
  );
  assert.equal(model.outputs.length, 1);
  assert.equal("name" in model.outputs[0], false);
  assert.equal(model.outputs[0].expression.includes("nodes.b"), true);
});

test("preserves the relative order of executable children", () => {
  const model = stripLocations(
    assertTransformed(`<workflow>
      <step id="first" src="./first.ts" />
      <scope id="second" />
      <step id="third" src="./third.ts" />
    </workflow>`),
  );
  assert.deepEqual(
    model.children.map((child) => child.id),
    ["first", "second", "third"],
  );
});

test("keeps anonymous outputs anonymous", () => {
  const model = stripLocations(
    assertTransformed(
      `<workflow><output><![CDATA[nodes.calculate]]></output></workflow>`,
    ),
  );
  assert.equal("name" in model.outputs[0], false);
  assert.equal(model.outputs[0].expression.includes("nodes.calculate"), true);
});

test("transforms multiple named outputs", () => {
  const model = stripLocations(
    assertTransformed(`<workflow>
      <output name="total"><![CDATA[nodes.calculate]]></output>
      <output name="status"><![CDATA["done"]]></output>
    </workflow>`),
  );
  assert.deepEqual(
    model.outputs.map((output) => output.name),
    ["total", "status"],
  );
  assert.equal(model.outputs[0].expression.includes("nodes.calculate"), true);
  assert.equal(model.outputs[1].expression.includes(`"done"`), true);
});

test("omits expression for inputs without source", () => {
  const model = stripLocations(
    assertTransformed(`<workflow><input name="number" /></workflow>`),
  );
  assert.deepEqual(model.inputs, [{ name: "number" }]);
});

test("treats blank input expressions as caller-provided input", () => {
  const model = stripLocations(
    assertTransformed(
      `<workflow><input name="number"><![CDATA[   ]]></input></workflow>`,
    ),
  );
  assert.equal(model.inputs[0].name, "number");
  assert.equal("expression" in model.inputs[0], false);
});

test("concatenates mixed text and CDATA in document order", () => {
  const model = stripLocations(
    assertTransformed(
      `<workflow><input name="expr">before<![CDATA[ a < b ]]>after</input></workflow>`,
    ),
  );
  assert.equal(model.inputs[0].expression, "before a < b after");
});

test("keeps step input expressions separate from module references", () => {
  const model = assertTransformed(`<workflow><step src="./a.mjs"><input name="n"><![CDATA[B]]></input></step></workflow>`);
  assert.deepEqual(model.children[0].source, { kind: "external", src: "./a.mjs" });
  assert.equal(model.children[0].inputs[0].expression, "B");
});

test("ignores comments when extracting source", () => {
  const model = stripLocations(
    assertTransformed(
      `<workflow><input name="expr">foo<!-- ignored -->bar</input></workflow>`,
    ),
  );
  assert.equal(model.inputs[0].expression, "foobar");
});

test("preserves whitespace inside valid source", () => {
  const model = stripLocations(
    assertTransformed(
      `<workflow><output><![CDATA[  nodes.calculate  ]]></output></workflow>`,
    ),
  );
  assert.equal(model.outputs[0].expression, "  nodes.calculate  ");
});

test("preserves parser source locations", () => {
  const document = parseXml(`<workflow>
  <input name="number"><![CDATA[1]]></input>
  <step id="calculate" src="./calculate.ts" />
  <output><![CDATA[nodes.calculate]]></output>
</workflow>`);
  const result = transformWorkflow(document, "located.xml");
  assert.equal(result.ok, true);

  assert.deepEqual(result.model.location, document.root.location);
  assert.deepEqual(
    result.model.inputs[0].location,
    findElement(document.root, "input").location,
  );
  assert.deepEqual(
    result.model.children[0].location,
    findElement(document.root, "step").location,
  );
  assert.deepEqual(
    result.model.outputs[0].location,
    findElement(document.root, "output").location,
  );
});

test("preserves sourcePath exactly", () => {
  const model = assertTransformed("<workflow />", "./flows/../calculate.xml");
  assert.equal(model.sourcePath, "./flows/../calculate.xml");
});

test("returns existing validation issues for illegal structure", () => {
  const document = parseXml(`<workflow><step /></workflow>`);
  const validation = validateWorkflowStructure(document);
  const result = transformWorkflow(document, "invalid.xml");

  assert.equal(validation.ok, false);
  assert.equal(result.ok, false);
  assert.deepEqual(result.issues, validation.issues);
  assert.equal("model" in result, false);
});

test("does not modify the original XmlDocument", () => {
  const document = parseXml(COMPLETE_EXAMPLE);
  const before = structuredClone(document);
  const result = transformWorkflow(document, "calculate.xml");

  assert.equal(result.ok, true);
  assert.deepEqual(document, before);
});

test("preserves optional contracts in the existing input and output positions", () => {
  const model = assertTransformed(`<workflow>
    <input name="a" schema="./a.json"/>
    <scope><input name="b" schema="./b.json">input.a</input>
      <step src="host"><input name="c" schema="./c.json">input.b</input></step>
      <output name="d" schema="./d.json">1</output></scope>
    <output schema="./e.json">2</output>
  </workflow>`);
  const [scope] = model.children;
  assert.deepEqual([model.inputs[0], scope.inputs[0], scope.children[0].inputs[0],
    scope.outputs[0], model.outputs[0]].map(binding => binding.schema),
    ["./a.json", "./b.json", "./c.json", "./d.json", "./e.json"]);
  for (const content of ['<output schema=" ">1</output>', '<input name="a" schema=""/>',
    '<step src="host"><output schema="./x">1</output></step>', '<scope schema="./x"/>']) {
    assert.equal(transform(`<workflow>${content}</workflow>`).ok, false);
  }
});
