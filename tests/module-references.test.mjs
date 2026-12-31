import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildWorkflow, runWorkflow, validateWorkflow } from "orcell";

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), "orcell modules-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "host");
  const pkg = join(source, "node_modules/@org/steps");
  await mkdir(pkg, { recursive: true });
  await writeFile(join(source, "package.json"), JSON.stringify({
    type: "module", imports: { "#local": "./local.js" },
  }));
  await writeFile(join(pkg, "package.json"), JSON.stringify({
    name: "@org/steps", type: "module", exports: {
      ".": { require: "./wrong.cjs", import: "./entry.js" }, "./same": "./entry.js",
    },
  }));
  await writeFile(join(pkg, "helper.js"), "export let n = 9; export const next = () => ++n;");
  await writeFile(join(pkg, "entry.js"), 'export { next as default } from "./helper.js";');
  await writeFile(join(source, "local.js"), "export default () => 12;");
  const file = join(source, "workflow.xml");
  async function build(body) {
    await writeFile(file, `<workflow>${body}</workflow>`);
    return (await buildWorkflow(file, join(root, "out"))).entryPath;
  }
  return { source, pkg, build, file };
}

test("resource checks and execution distinguish literal filenames from URL components", async t => {
  const { source, file, build } = await project(t);
  const base = join(source, "step.mjs");
  await writeFile(base, "export default () => 111;");
  const cases = [
    ["./step.mjs#alt.mjs", 333],
    ["./step%20alt.mjs", 555],
    ["../host/step alt.mjs", 444],
  ];
  // Windows does not permit a literal question mark in a filename.
  if (process.platform !== "win32") cases.unshift(["./step.mjs?alt.mjs", 222]);
  for (const [src, value] of cases) {
    await writeFile(join(source, src), `export default () => ${value};`);
  }
  cases.push([pathToFileURL(base).href + "?alt.mjs#fragment", 111]);
  for (const [src, value] of cases) {
    const entry = await build(`<step id="x" src="${src}"/><output>nodes.x</output>`);
    await validateWorkflow(file, { resources: true });
    assert.equal(await runWorkflow(entry), value, src);
    if (src.startsWith(".")) {
      await rm(join(source, src));
      await assert.rejects(validateWorkflow(file, { resources: true }), { code: "ENOENT" });
    }
  }
});

test("ESM imports, subpaths and cached modules resolve from XML, helpers from their package", async t => {
  const { build } = await project(t);
  const entry = await build(`
    <step id="a" src="@org/steps"/><step id="b" src="@org/steps/same"/>
    <step id="c" src="#local"/><output>[nodes.a, nodes.b, nodes.c]</output>`);
  assert.deepEqual(await runWorkflow(entry), [10, 11, 12]);
  assert.deepEqual(await runWorkflow(entry), [12, 13, 12]);
});

test("build defers resolution, respects package encapsulation and never guesses a file", async t => {
  const { build } = await project(t);
  await assert.rejects(runWorkflow(await build('<step src="local.js"/>')), { code: "ERR_MODULE_NOT_FOUND" });
  await assert.rejects(runWorkflow(await build('<step src="@org/steps/helper.js"/>')),
    { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  await assert.rejects(runWorkflow(await build('<step src="node:crypto"/>')), /must be a function/);
});

test("named, default and built-in functions receive the usual single input object", async t => {
  const { build, pkg } = await project(t);
  await writeFile(join(pkg, "entry.js"), `
    export async function double({ n }) { return n * 2; }
    export default () => 6;
  `);
  const entry = await build(`
    <step id="a" src="@org/steps" export="default"/>
    <step id="b" src="@org/steps" export="double"><input name="n">nodes.a</input></step>
    <step id="c" src="node:crypto" export="randomUUID"/>
    <output>[nodes.b, nodes.c]</output>`);
  const [n, uuid] = await runWorkflow(entry);
  assert.equal(n, 12);
  assert.match(uuid, /^[a-f0-9-]{36}$/);
});

test("export is nonblank, literal, own and callable without constructing a class", async t => {
  const { source, build } = await project(t);
  await writeFile(join(source, "local.js"), "export const obj = { f() {} }; export class C {}");
  const step = name => build(`<step src="./local.js" export="${name}"/>`);
  for (const name of ["", "  "]) {
    await assert.rejects(step(name), error => error.issues[0].code === "empty-attribute-value");
  }
  for (const name of ["default", "toString", "obj.f", "obj.f()"]) {
    await assert.rejects(runWorkflow(await step(name)), { message: `Step module is missing export "${name}"` });
  }
  for (const name of ["obj", "C"]) {
    await assert.rejects(runWorkflow(await step(name)), /must be a function callable without new/);
  }
});

test("resource mode resolves packages and built-ins without evaluating code or exports", async t => {
  const { file, pkg, build } = await project(t);
  await writeFile(join(pkg, "entry.js"), "throw Error('unexpected import');");
  await build(`
    <comment text="off" disabled="true"><step src="node:missing"/></comment>
    <step src="node:crypto" export="missing"/><step src="@org/steps"/>
    <step src="#local"/><step src="@org/steps/same"/>
    <output>(() => { throw Error("unexpected expression"); })()</output>`);
  await validateWorkflow(file, { resources: true });
  for (const [src, error] of [
    ["node:missing", /Unknown Node.js built-in/],
    ["@org/steps/helper.js", { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }],
    ["local.js", { code: "ERR_MODULE_NOT_FOUND" }],
    ["./missing.js", { code: "ENOENT" }],
  ]) {
    await build(`<step src="${src}"/>`);
    await validateWorkflow(file);
    await assert.rejects(validateWorkflow(file, { resources: true }), error);
  }
  await rm(join(pkg, "entry.js"));
  await build('<step src="@org/steps"/>');
  await assert.rejects(validateWorkflow(file, { resources: true }), /entry.js/);
});
