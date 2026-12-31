import assert from "node:assert/strict";
import { test } from "node:test";
import { transformWorkflow } from "../dist/model-transform.js";
import { parseXml } from "../dist/xml-parse.js";
import { generateFunctionModules } from "../dist/function-module-generator.js";

test("only explicit XML paths and file URLs are workflow sources", () => {
  const refs = ["./a.xml", "../b.xml", "/tmp/c.xml", "file:///tmp/d%2Exml?x"];
  const modules = ["a.xml", "pkg/x.xml", "node:path", "./x.ts", "./x.js"];
  const result = transformWorkflow(parseXml(`<workflow>
    <comment text="enabled">${[...refs, ...modules].map(src => `<step src="${src}"/>`).join("")}</comment>
    <comment text="skip" disabled="true"><step src="./missing.xml" export="x"/></comment>
  </workflow>`), "main.xml");
  assert.equal(result.ok, true);
  assert.deepEqual(result.model.children.slice(0, refs.length).map(n => n.source),
    refs.map(src => ({ kind: "workflow", src })));
  assert.deepEqual(generateFunctionModules(result.model).modules.map(m => m.src), modules);
  const invalid = transformWorkflow(parseXml('<workflow><step src="./a.xml" export="default"/></workflow>'), "main.xml");
  assert.equal(invalid.issues[0].code, "workflow-export");
});
