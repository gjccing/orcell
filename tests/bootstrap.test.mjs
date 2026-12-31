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
  await edit("cli/validate", "Valid workflow", "Checked by XML");
  await edit("cli/build", "nodes.artifact.entryPath", '"built by XML"');
  await edit("cli/exec", "nodes.result</output>", '"42"</output>');
  await edit("cli/status", "nodes.snapshot</output>", "nodes.snapshot.status</output>");
  await edit("observability/replay", '?? "unknown"', '?? "incomplete"');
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
  await writeFile(join(cwd, "ok.xml"), "<workflow><output>7</output></workflow>");
  const cli = (cmd, file = "ok.xml") => {
    const result = run("bin/orcell.mjs", cmd, file);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(cli("validate"), "Checked by XML: " + join(cwd, "ok.xml"));
  assert.equal(cli("build"), "built by XML");
  assert.equal(cli("exec"), "42");
  const logs = (await readdir(join(cwd, ".workflow"))).filter(f => f.endsWith(".jsonl"));
  assert.equal(logs.length, 1);
  const log = join(cwd, ".workflow", logs[0]);
  assert.equal(cli("status", log), "completed");
  const events = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(new Set(events.map(e => e.runId)).size, 1);
  assert.ok(!events.some(e => e.type === "task.started"));
  await writeFile(join(cwd, "partial.jsonl"), JSON.stringify(events[0]));
  assert.equal(cli("status", "partial.jsonl"), "incomplete");
  const replay = library('import { replayRunEvents } from "orcell/events"; console.log((await replayRunEvents("partial.jsonl")).status)');
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(replay.stdout.trim(), "incomplete");
  await rm(join(cwd, "dist/compiler/build.gen.mjs"));
  const missing = library('await buildWorkflow("test.xml", "out")');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ERR_MODULE_NOT_FOUND.*build.gen.mjs/);
});

test("depth-first validation finishes earlier children before reading a missing sibling", async t => {
  const { validateWorkflow, buildWorkflow } = await import("orcell");
  const dir = await mkdtemp(join(tmpdir(), "orcell-order-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "root.xml");
  await writeFile(path, '<workflow><step src="./child.xml"/><step src="./missing.xml"/></workflow>');
  const child = join(dir, "child.xml");
  await writeFile(child, "<workflow><output>1 +</output></workflow>");
  await assert.rejects(validateWorkflow(path), /root.xml:1:.*child.xml.*Invalid expression/);
  await assert.rejects(buildWorkflow(path, dir), /root.xml:1:.*child.xml.*Invalid expression/);
  await writeFile(child, '<workflow><step src="./absent.js"/></workflow>');
  await assert.rejects(validateWorkflow(path, { resources: true }), /child.xml.*absent.js/);
  await assert.rejects(validateWorkflow(path), /missing.xml/);
});
