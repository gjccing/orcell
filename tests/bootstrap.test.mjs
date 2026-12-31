import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

// Recompile only the copied XML. Never patch the test runner's own installation.
test("relocated compiler executes the changed XML and has no native fallback", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orcell seed #")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let cwd = join(dir, "seed");
  for (const name of ["dist", "src", "scripts", "bin", "package.json"]) {
    await cp(name, join(cwd, name), { recursive: true });
  }
  await symlink(resolve("node_modules"), join(cwd, "node_modules"), "dir");
  const run = (...args) => spawnSync(process.execPath, args, { cwd, encoding: "utf8" });
  const library = body => run("--input-type=module", "-e",
    'import { buildWorkflow, validateWorkflow } from "orcell"; ' + body);
  async function edit(file, from, to) {
    const path = join(cwd, "src", file + ".xml");
    const xml = await readFile(path, "utf8");
    assert.ok(xml.includes(from));
    await writeFile(path, xml.replace(from, to));
  }
  await edit("compiler/build", "nodes.artifact</output>", "nodes.artifact.sourcePath</output>");
  await edit("compiler/validate", "input.resources", "true");
  const built = run("scripts/bootstrap.mjs");
  assert.equal(built.status, 0, built.stderr);
  for (const file of await readdir(join(cwd, "dist"), { recursive: true })) {
    if (!file.endsWith(".mjs")) continue;
    const text = await readFile(join(cwd, "dist", file), "utf8");
    assert.ok(!text.includes("file:") && !text.includes(process.cwd()), file);
  }
  await rename(cwd, join(dir, "moved"));
  cwd = join(dir, "moved");
  await rm(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "test.xml"), '<workflow><step src="./absent.js"/></workflow>');
  const build = library('console.log(await buildWorkflow("test.xml", "out"))');
  assert.equal(build.status, 0, build.stderr);
  assert.equal(build.stdout.trim(), join(cwd, "test.xml"));
  const validate = library('await validateWorkflow("test.xml")');
  assert.equal(validate.status, 1);
  assert.match(validate.stderr, /ENOENT.*absent.js/);
  await rm(join(cwd, "dist/compiler/build.gen.mjs"));
  const missing = library('await buildWorkflow("test.xml", "out")');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ERR_MODULE_NOT_FOUND.*build.gen.mjs/);
});
