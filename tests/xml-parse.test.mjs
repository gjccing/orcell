import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseXml, XmlParseError } from "../dist/language/xml.js";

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

function elementChildren(node) {
  return node.children.filter((child) => child.type === "element");
}

function findChild(node, name) {
  return elementChildren(node).find((child) => child.name === name);
}

function attribute(node, name) {
  return node.attributes.find((item) => item.name === name)?.value;
}

test("parses the complete workflow example without losing mixed step content", () => {
  const document = parseXml(COMPLETE_EXAMPLE);
  assert.equal(document.root.name, "workflow");

  const workflowChildren = elementChildren(document.root).map((child) => child.name);
  assert.deepEqual(workflowChildren, ["input", "step", "scope", "output"]);

  const prepare = findChild(document.root, "step");
  assert.equal(attribute(prepare, "id"), "prepare");
  assert.equal(findChild(prepare, "input").name, "input");
  assert.equal(
    findChild(prepare, "input").children.find((child) => child.type === "cdata")?.value,
    "input.number",
  );

  const inline = prepare.children.find((child) => child.type === "cdata");
  assert.ok(inline);
  assert.match(inline.value, /export default function \(input\)/);
  assert.match(inline.value, /return input\.number \* 2;/);
  assert.equal(
    prepare.children.filter((child) => child.type === "cdata").length,
    1,
  );

  const process = findChild(document.root, "scope");
  const calculate = findChild(process, "step");
  assert.equal(attribute(calculate, "src"), "./calculate.ts");
  assert.equal(
    calculate.children.some((child) => child.type === "cdata"),
    false,
  );
});

test("preserves XML declaration, comments, and source locations", () => {
  const document = parseXml(`<?xml version="1.0" encoding="UTF-8"?>
<!-- before -->
<workflow>
  <!-- inside -->
  <input name="n"><![CDATA[1]]></input>
</workflow>`);

  assert.ok(document.declaration);
  assert.match(document.declaration.value, /version="1.0"/);
  assert.equal(
    document.children.some(
      (child) => child.type === "comment" && child.value === " before ",
    ),
    true,
  );
  assert.equal(document.root.location?.line, 3);
  assert.equal(document.root.location?.column, 1);

  const comment = document.root.children.find((child) => child.type === "comment");
  assert.equal(comment?.value, " inside ");
});

test("preserves CDATA separately from ordinary text", () => {
  const document = parseXml(
    `<workflow><input name="expr">before<![CDATA[ a < b && c ]]>after</input></workflow>`,
  );
  const input = findChild(document.root, "input");
  assert.deepEqual(
    input.children.map((child) => [child.type, child.value]),
    [
      ["text", "before"],
      ["cdata", " a < b && c "],
      ["text", "after"],
    ],
  );
});

test("decodes escaped characters in text and attributes", () => {
  const document = parseXml(
    `<workflow><input name="cmp">a &lt; b &amp;&amp; c &quot;d&quot; &apos;e&apos;</input></workflow>`,
  );
  const input = findChild(document.root, "input");
  assert.equal(input.children[0]?.value, `a < b && c "d" 'e'`);
});

test("parses self-closing elements and nested scopes", () => {
  const document = parseXml(`<workflow>
  <step id="load" src="./load.ts" />
  <scope id="outer">
    <scope id="inner">
      <step src="./inner.ts" />
    </scope>
  </scope>
</workflow>`);

  const load = findChild(document.root, "step");
  assert.equal(attribute(load, "src"), "./load.ts");
  assert.deepEqual(load.children, []);

  const outer = findChild(document.root, "scope");
  const inner = findChild(outer, "scope");
  assert.equal(attribute(inner, "id"), "inner");
  assert.equal(attribute(findChild(inner, "step"), "src"), "./inner.ts");
});

test("keeps formatting whitespace and relative executable order", () => {
  const document = parseXml(`<workflow>
  <step id="first" src="./first.ts" />

  <output>
    <![CDATA[nodes.second]]>
  </output>

  <scope id="second">
    <step id="nested" src="./nested.ts" />
  </scope>
</workflow>`);

  assert.equal(
    document.root.children.some(
      (child) => child.type === "text" && /^[ \t\n\r]+$/.test(child.value),
    ),
    true,
  );
  assert.deepEqual(
    elementChildren(document.root).map((child) => [
      child.name,
      attribute(child, "id") ?? null,
    ]),
    [
      ["step", "first"],
      ["output", null],
      ["scope", "second"],
    ],
  );
});

test("keeps split inline step source distinct from input expressions", () => {
  const document = parseXml(`<step>
  <![CDATA[export default function (input) {]]>
  <input name="value"><![CDATA[input.value]]></input>
  <![CDATA[return input.value; }]]>
</step>`);

  assert.equal(document.root.name, "step");
  assert.deepEqual(
    document.root.children
      .filter((child) => child.type !== "text")
      .map((child) =>
        child.type === "element"
          ? ["element", child.name, child.children.find((item) => item.type === "cdata")?.value]
          : [child.type, child.value],
      ),
    [
      ["cdata", "export default function (input) {"],
      ["element", "input", "input.value"],
      ["cdata", "return input.value; }"],
    ],
  );
});

test("rejects malformed XML and reports a source location", () => {
  assert.throws(
    () => parseXml("<workflow><step></workflow>"),
    (error) => {
      assert.equal(error instanceof XmlParseError, true);
      assert.equal(typeof error.location?.line, "number");
      assert.equal(typeof error.location?.column, "number");
      return true;
    },
  );
});

test("rejects documents without a root element", () => {
  assert.throws(() => parseXml(""), XmlParseError);
  assert.throws(() => parseXml("<?xml version=\"1.0\"?>"), XmlParseError);
});

test("does not resolve external entities or read external resources", () => {
  const directory = mkdtempSync(join(tmpdir(), "orcell-xml-"));
  const secretPath = join(directory, "secret.txt");
  writeFileSync(secretPath, "TOP-SECRET-VALUE");

  const xml = `<!DOCTYPE workflow [
    <!ENTITY xxe SYSTEM "file://${secretPath}">
  ]>
  <workflow>&xxe;</workflow>`;

  assert.throws(
    () => parseXml(xml),
    (error) => {
      assert.equal(error instanceof XmlParseError, true);
      assert.equal(String(error.message).includes("TOP-SECRET-VALUE"), false);
      return true;
    },
  );
});

test("uses the same root element object in document.root and document.children", () => {
  const document = parseXml(`<!-- before --><workflow><step src="./a.ts" /></workflow>`);
  const rootChild = document.children.find((node) => node.type === "element");
  assert.strictEqual(document.root, rootChild);
});

test("rejects CDATA outside the root element", () => {
  assert.throws(() => parseXml(`<![CDATA[foo]]><workflow/>`), XmlParseError);
  assert.throws(() => parseXml(`<workflow/><![CDATA[foo]]>`), XmlParseError);
  assert.throws(() => parseXml(`<workflow/><![CDATA[   ]]>`), XmlParseError);
});

test("keeps legal CDATA inside the root element", () => {
  const document = parseXml(
    `<workflow><input name="n"><![CDATA[1]]></input></workflow>`,
  );
  const input = findChild(document.root, "input");
  assert.equal(input.children.find((child) => child.type === "cdata")?.value, "1");
});

test("still accepts XML declaration, comments, and formatting whitespace around the root", () => {
  const document = parseXml(`<?xml version="1.0"?>
<!-- before -->
<workflow>
  <!-- inside -->
</workflow>
<!-- after -->`);
  assert.ok(document.declaration);
  assert.equal(document.root.name, "workflow");
  assert.equal(
    document.children.some((child) => child.type === "comment"),
    true,
  );
});

test("still rejects multiple root elements", () => {
  assert.throws(
    () => parseXml(`<workflow></workflow><workflow></workflow>`),
    XmlParseError,
  );
});

test("does not expand internal DTD entities", () => {
  const xml = `<!DOCTYPE workflow [
    <!ENTITY a "AAAA">
    <!ENTITY b "&a;&a;&a;&a;">
  ]>
  <workflow>&b;</workflow>`;

  assert.throws(() => parseXml(xml), XmlParseError);
});
