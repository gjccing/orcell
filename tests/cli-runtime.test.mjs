import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("exec selects the workflow project runtime with external steps and their helpers", async t => {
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
  function run(root, path = "workflow.xml", expected = root, from = cwd) {
    const result = spawnSync(process.execPath, [join(root, "bin/orcell.mjs"), "exec", path], {
      cwd: from, encoding: "utf8", timeout: 10000,
      env: { ...process.env, EXPECT_RUNTIME: pathToFileURL(join(expected, "dist/runtime.js")).href },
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
  run(resolve("."), "workflow.xml", local);
  await writeFile(join(local, "package.json"), JSON.stringify({
    name: "orcell", type: "module", version: "99.0.0", exports: { "./runtime": "./dist/runtime.js" },
  }));
  await symlink(join(cwd, "step.mjs"), join(cwd, "linked.mjs"));
  await writeFile(join(cwd, "linked.xml"),
    '<workflow><step id="x" src="./linked.mjs"/><output>nodes.x</output></workflow>');
  run(resolve("."), "linked.xml", local);
  const outside = await mkdtemp(join(tmpdir(), "other-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  run(resolve("."), join(cwd, "linked.xml"), local, outside);
  await symlink(join(local, "bin/orcell.mjs"), join(cwd, "orcell"));
  const linked = spawnSync(process.execPath, [join(cwd, "orcell"), "exec", "workflow.xml"], {
    cwd, encoding: "utf8", env: { ...process.env, EXPECT_RUNTIME: pathToFileURL(join(local, "dist/runtime.js")).href },
  });
  assert.equal(linked.status, 0, linked.stderr);
  assert.deepEqual(JSON.parse(linked.stdout), [true, false, true]);

  const nested = join(cwd, "nested");
  await mkdir(join(nested, "node_modules"), { recursive: true });
  await symlink(resolve("."), join(nested, "node_modules/orcell"), "junction");
  await writeFile(join(nested, "helper.mjs"), 'export { getSignal as signal } from "orcell/runtime";');
  await writeFile(join(cwd, "helper.mjs"), 'export { signal } from "./nested/helper.mjs";');
  const conflict = spawnSync(process.execPath, [join(local, "bin/orcell.mjs"), "exec", "workflow.xml"], {
    cwd, encoding: "utf8",
  });
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Conflicting orcell\/runtime/);
});
