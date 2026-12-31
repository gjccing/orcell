import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runWorkflow } from "orcell";

async function install(t) {
  const cwd = await mkdtemp(join(tmpdir(), "orcell host-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (command, ...args) => execFileSync(command, args, {
    cwd, encoding: "utf8", timeout: 30000, stdio: "pipe",
    env: {
      ...process.env, pnpm_config_verify_deps_before_run: "false",
      npm_config_offline: "true", npm_config_cache: join(cwd, ".npm"),
    },
  }).trim();
  await writeFile(join(cwd, "package.json"), '{"name":"host","type":"module","private":true}');
  const functions = join(cwd, "functions");
  await mkdir(functions);
  await writeFile(join(functions, "package.json"), JSON.stringify({
    name: "@host/functions", version: "1.0.0", type: "module",
    exports: { "./math": { host: "./math.js", default: "./wrong.js" } },
  }));
  await writeFile(join(functions, "math.js"), "export const double = ({ n }) => n * 2;");
  // Use real tarballs from the frozen install so the test needs no registry.
  const installed = execFileSync("pnpm", ["list", "--prod", "--depth", "Infinity", "--parseable"],
    { encoding: "utf8" }).trim().split(/\r?\n/);
  const packages = await Promise.all([functions, ...installed].map(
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

  await t.test("installed CLI, global CLI, direct artifact and library agree", () => acceptance(cwd));
});

async function acceptance(cwd) {
  const files = {
    "workflow.xml": `<workflow>
      <description>Ordinary host project</description>
      <input name="data" schema="./data.json"/>
      <comment text="skip" disabled="true"><step src="not-installed"/></comment>
      <comment text="enabled">
        <step id="a" src="./local.js"><input name="data">input.data</input></step>
      </comment>
      <step id="b" src="./typed.ts"><input name="n">nodes.a</input></step>
      <step id="c" src="@host/functions/math" export="double"><input name="n">nodes.b</input></step>
      <step id="uuid" src="node:crypto" export="randomUUID"/>
      <step src="host-control"><input name="mode">input.data.mode</input></step>
      <output>[nodes.c, input.data.n, nodes.uuid.length]</output>
    </workflow>`,
    "data.json": JSON.stringify({ type: "object", required: ["n", "mode"], properties: {
      n: { type: "integer" }, mode: { type: "string", minLength: 1 },
    } }),
    "local.js": `
      import { writeFileSync } from "node:fs";
      import { getSignal } from "orcell/runtime";
      import { signal } from "./helper.js";
      writeFileSync("imported", "");
      export default ({ data }) => {
        if (getSignal() !== signal()) throw Error("wrong runtime");
        return ++data.n;
      };`,
    "helper.js": 'export { getSignal as signal } from "orcell/runtime";',
    "typed.ts": "export default ({ n }: { n: number }): number => n + 1;",
    "loader.mjs": `
      import { registerHooks } from "node:module";
      registerHooks({ resolve(s, ctx, next) {
        return next(s === "host-control" ? "./control.js" : s, ctx);
      }});`,
    "control.js": `
      import { retain } from "orcell/runtime";
      export default ({ mode }) => {
        console.warn("host " + mode);
        if (mode === "fail") throw Error("host failure");
        if (mode === "cancel") {
          const timer = setInterval(() => {}, 1000);
          retain(() => clearInterval(timer));
          setImmediate(() => process.kill(process.pid, "SIGINT"));
        }
      };`,
    "library.js": `
      import { startWorkflow } from "orcell";
      const input = JSON.parse(process.argv[3]);
      const handle = startWorkflow(process.argv[2], input, { captureConsole: true });
      process.once("SIGINT", () => handle.abort("SIGINT"));
      console.error("Log: " + handle.logPath);
      try { console.log(JSON.stringify(await handle.result)); }
      catch { process.exitCode = handle.getRunSnapshot().status === "cancelled" ? 130 : 1; }
      if (input.data.n !== 4) throw Error("mutated caller data");`,
  };
  for (const [name, text] of Object.entries(files)) await writeFile(join(cwd, name), text);
  const global = resolve("bin/orcell.mjs");
  const local = join(cwd, "node_modules/orcell/bin/orcell.mjs");
  function node(status, ...args) {
    const result = spawnSync(process.execPath, args, {
      cwd, timeout: 15000, encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: "--import=./loader.mjs --experimental-strip-types --conditions=host --disable-warning=ExperimentalWarning" },
    });
    assert.equal(result.status, status, result.stderr);
    return result;
  }
  node(0, global, "validate", "workflow.xml", "--resources");
  const entry = node(0, global, "build", "workflow.xml").stdout.trim();
  // This test process imports the repository copy, not the installed owner.
  await assert.rejects(runWorkflow(entry), /different Orcell runtime/);
  await assert.rejects(readFile(join(cwd, "imported")), { code: "ENOENT" });

  for (const [mode, status, terminal] of [
    ["ok", 0, "completed"], ["fail", 1, "failed"], ["cancel", 130, "cancelled"],
  ]) {
    const input = JSON.stringify({ data: { n: 4, mode } });
    const runs = [
      node(status, global, "exec", "workflow.xml", "--input", input),
      node(status, local, "exec", "workflow.xml", "--input", input),
      node(status, entry, "--input", input),
      node(status, "library.js", entry, input),
    ];
    let expected;
    for (const { stdout, stderr } of runs) {
      assert.equal(stdout, status ? "" : "[12,4,36]\n");
      const path = stderr.match(/^Log: (.+)$/m)[1];
      const events = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      assert.equal(events.at(-1).type, "workflow." + terminal);
      assert.ok(events.some(e => e.type === "stderr" && e.text === "host " + mode));
      assert.equal(events.filter(e => e.type === "task.started").length, 5);
      if (mode === "cancel") assert.ok(events.some(e => e.type === "resource.released"));
      if (mode === "fail") assert.equal(events.at(-1).error, "host failure");
      const comparable = events.map(({ type, sequence, definitionIdentity, nodeKey, stepIdentity, text }) =>
        ({ type, sequence, definitionIdentity, nodeKey, stepIdentity, text }));
      expected ??= comparable;
      assert.deepEqual(comparable, expected);
    }
  }
}
