import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("exec shares the running CLI runtime with external steps and their helpers", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "orcell runtime-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const local = join(cwd, "node_modules/orcell");
  await writeFile(join(cwd, "workflow.xml"),
    '<workflow><step id="x" src="./step.mjs"/><output>nodes.x</output></workflow>');
  await writeFile(join(cwd, "step.mjs"), `
    import { getSignal } from "orcell/runtime";
    import { signal } from "./helper.mjs";
    export default async () => [
      getSignal() === signal(), getSignal().aborted,
      getSignal === (await import(process.env.EXPECT_RUNTIME)).getSignal
    ];
  `);
  await writeFile(join(cwd, "helper.mjs"), 'export { getSignal as signal } from "orcell/runtime";');
  function run(root, path = "workflow.xml") {
    const result = spawnSync(process.execPath, [join(root, "bin/orcell.mjs"), "exec", path], {
      cwd, encoding: "utf8", timeout: 10000,
      env: { ...process.env, EXPECT_RUNTIME: pathToFileURL(join(root, "dist/runtime.js")).href },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [true, false, true]);
  }
  run(resolve("."));
  await mkdir(local, { recursive: true });
  for (const path of ["bin", "dist", "package.json"]) {
    await cp(path, join(local, path), { recursive: true });
  }
  await symlink(resolve("node_modules"), join(local, "node_modules"), "junction");
  run(local);
  run(resolve("."));
  await writeFile(join(local, "package.json"), JSON.stringify({
    name: "orcell", type: "module", version: "99.0.0", exports: { "./runtime": "./dist/runtime.js" },
  }));
  await symlink(join(cwd, "step.mjs"), join(cwd, "linked.mjs"));
  await writeFile(join(cwd, "linked.xml"),
    '<workflow><step id="x" src="./linked.mjs"/><output>nodes.x</output></workflow>');
  run(resolve("."), "linked.xml");
});
