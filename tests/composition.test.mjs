import assert from "node:assert/strict";
import { test } from "node:test";
import { transformWorkflow } from "../dist/model-transform.js";
import { parseXml } from "../dist/xml-parse.js";
import { generateFunctionModules } from "../dist/function-module-generator.js";

import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { buildWorkflow, runWorkflow, startWorkflow, validateWorkflow } from "orcell";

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

async function project(t, xml, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orcell compose-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "root.xml");
  await mkdir(join(dir, "sub"));
  for (const [name, content] of Object.entries({ "root.xml": xml, ...files })) {
    await writeFile(join(dir, name), content);
  }
  return { dir, source, build: () => buildWorkflow(source, join(dir, "out")) };
}

const parent = '<workflow>\n<scope><step src="./sub/child.xml"/></scope></workflow>';
test("compile validates the enabled graph without evaluating code, including resource checks", async t => {
  const { dir, source, build } = await project(t, parent, {
    "sub/child.xml": `<workflow>
      <comment text="off" disabled="true"><step src="../root.xml"/><step src="./missing.xml"/></comment>
      <step src="./boom.mjs"/><output>await import("./missing.mjs")</output>
    </workflow>`,
    "sub/boom.mjs": 'throw Error("evaluated")',
  });
  await validateWorkflow(source, { resources: true });
  await rm(join(dir, "sub/boom.mjs"));
  await validateWorkflow(source);
  await build();
  await assert.rejects(validateWorkflow(source, { resources: true }), /root.xml:2:.*child.xml.*boom.mjs/s);
});

test("both validate and build diagnose nested read, parse, structure and expression errors", async t => {
  const { dir, source, build } = await project(t, parent);
  const child = join(dir, "sub/child.xml");
  for (const [xml, reason] of [
    [undefined, /ENOENT/], ["<workflow>", /child.xml:\d+:\d+/],
    ["<workflow><step/></workflow>", /child.xml:1:.*requires/],
    ["<workflow>\n<output>1 +</output></workflow>", /Invalid expression at 2:/],
  ]) {
    if (xml) await writeFile(child, xml);
    for (const check of [build, () => validateWorkflow(source)]) {
      await assert.rejects(check(), error => {
        assert.match(error.message, /root.xml:2:\d+ -> .*child.xml/);
        assert.match(error.message, reason);
        return true;
      });
    }
  }
  assert.deepEqual((await readdir(dir)).sort(), ["root.xml", "sub"]);
});

test("active canonical paths reject cycles through aliases and symlinks", async t => {
  const { dir, source, build } = await project(t, parent, {
    "sub/child.xml": '<workflow><step src="./../third.xml"/></workflow>',
  });
  await symlink(source, join(dir, "link.xml"));
  for (const target of ["./sub/../root.xml", "./link.xml", pathToFileURL(source).href]) {
    await writeFile(join(dir, "third.xml"), `<workflow><step src="${target}"/></workflow>`);
    await assert.rejects(build(), /Circular workflow reference: .*root.xml -> .*child.xml -> .*third.xml -> .*root.xml/);
  }
});

test("moved artifacts reuse compiled children and preserve each XML module parent without XML at runtime", async t => {
  const { dir, source, build } = await project(t, "", {
    "sub/child #.xml": `<workflow>
      <step id="x" src="./x.mjs"/>
      <output>[nodes.x, (await import("./expr.mjs")).v]</output>
    </workflow>`,
    "x.mjs": 'export default () => "root"',
    "sub/x.mjs": 'export default () => "child"',
    "sub/expr.mjs": 'export const v = "expr"',
  });
  const path = join(dir, "sub/child #.xml");
  await symlink(path, join(dir, "alias.xml"));
  await writeFile(source, `<workflow>
    <step id="x" src="./x.mjs"/>
    <step id="a" src="${path}"/>
    <step id="b" src="${pathToFileURL(path)}"/>
    <step id="c" src="./alias.xml"/>
    <output>[nodes.x, nodes.a, nodes.b, nodes.c]</output>
  </workflow>`);
  const { directory } = await build();
  assert.deepEqual((await readdir(directory)).sort(), ["child-0.gen.mjs", "workflow.gen.mjs"]);
  const moved = join(dir, "new #artifact");
  await rename(directory, moved);
  await rm(source);
  await rm(path);
  const child = await readFile(join(moved, "child-0.gen.mjs"), "utf8");
  assert.doesNotMatch(child, /runCli|parseXml/);
  const entry = join(moved, "workflow.gen.mjs");
  const pair = ["child", "expr"];
  assert.deepEqual(await runWorkflow(entry), ["root", pair, pair, pair]);
});
