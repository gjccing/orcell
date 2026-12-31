import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

async function install(t) {
  const cwd = await mkdtemp(join(tmpdir(), "orcell host-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (command, ...args) => execFileSync(command, args, {
    cwd, encoding: "utf8", timeout: 30000, stdio: "pipe",
    env: { ...process.env, pnpm_config_verify_deps_before_run: "false", npm_config_offline: "true", npm_config_cache: join(cwd, ".npm") },
  }).trim();
  await writeFile(join(cwd, "package.json"), '{"name":"host","type":"module","private":true}');
  // Use real tarballs from the frozen install so the test needs no registry.
  const packages = await Promise.all([".", "node_modules/acorn", "node_modules/@xmldom/xmldom"].map(
    async path => run("npm", "pack", "--ignore-scripts", "--silent", await realpath(path)),
  ));
  run("npm", "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", ...packages);
  return { cwd, run };
}

test("a packed local install exposes the CLI and library in an existing project", async t => {
  const { cwd, run } = await install(t);
  await writeFile(join(cwd, ".env"), "ORCELL_FIXTURE_SECRET=unwanted");
  await writeFile(join(cwd, "step.js"), "export default () => process.env.ORCELL_FIXTURE_SECRET ?? 'host';");
  await writeFile(join(cwd, "workflow.xml"),
    '<workflow><step id="x" src="./step.js"/><output>nodes.x</output></workflow>');
  assert.equal(run("pnpm", "exec", "orcell", "exec", "workflow.xml"), '"host"');
  assert.equal(run(process.execPath, "--input-type=module", "-e", `
    import { buildWorkflow, runWorkflow } from "orcell";
    const artifact = await buildWorkflow("workflow.xml", "out");
    console.log(await runWorkflow(artifact.entryPath));
  `), "host");
});
