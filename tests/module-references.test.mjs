import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildWorkflow, runWorkflow } from "orcell";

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
