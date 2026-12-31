import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

async function host(t, files) {
  const cwd = await mkdtemp(join(tmpdir(), "host loader-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const [name, code] of Object.entries({ "package.json": '{"type":"module"}', ...files })) {
    await writeFile(join(cwd, name), code);
  }
  return (command, options = "", ...args) => spawnSync(process.execPath, [
    resolve("bin/orcell.mjs"), command, "workflow.xml", ...args,
  ], { cwd, env: { ...process.env, NODE_OPTIONS: options }, encoding: "utf8", timeout: 10000 });
}

test("host Node loads JS, native CommonJS namespaces and erasable TypeScript", async t => {
  const run = await host(t, {
    "workflow.xml": `<workflow>
      <step id="a" src="./step.js"/><step id="b" src="./step.mjs"/>
      <step id="c" src="./step.cjs"/><step id="d" src="./step.ts"/>
      <step id="e" src="./named.cjs" export="named"/>
      <output>[nodes.a,nodes.b,nodes.c,nodes.d,nodes.e]</output>
    </workflow>`,
    "step.js": "export default () => 1;",
    "step.mjs": "export default () => 2;",
    "step.cjs": "module.exports = () => 3;",
    "step.ts": "export default (): number => 4;",
    "named.cjs": "exports.named = () => 5;",
    "tsconfig.json": "intentionally invalid",
  });
  const result = run("exec", "--experimental-strip-types");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [1, 2, 3, 4, 5]);
});

test("Orcell does not transform unsupported TS or synthesize CommonJS named exports", async t => {
  const ts = await host(t, {
    "workflow.xml": '<workflow><step src="./step.ts"/></workflow>',
    "step.ts": "enum Value { First }; export default () => Value.First;",
  });
  const unsupported = ts("exec", "--experimental-strip-types");
  assert.equal(unsupported.status, 1);
  assert.match(unsupported.stderr, /enum|strip-only/i);
  const cjs = await host(t, {
    "workflow.xml": '<workflow><step src="./step.cjs" export="dynamic"/></workflow>',
    "step.cjs": 'module.exports["dyna" + "mic"] = () => 5;',
  });
  const missing = cjs("exec");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /missing export "dynamic"/);
});

const loader = `
  import { registerHooks } from "node:module";
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "from-host") return next(specifier, context);
      if (!context.parentURL.endsWith("/workflow.xml") || !context.conditions.includes("custom")) {
        throw Error("lost host context");
      }
      return { url: "host:step", format: "module", shortCircuit: true };
    },
    load(url, context, next) {
      if (url !== "host:step") return next(url, context);
      return { format: "module", source: "export default () => 'loaded';", shortCircuit: true };
    }
  });
`;
const options = "--import=./loader.mjs --conditions=custom";
const virtual = {
  "loader.mjs": loader,
  "workflow.xml": '<workflow><step id="x" src="from-host"/><output>nodes.x</output></workflow>',
};

test("a preloaded host hook participates in both resolution and loading", async t => {
  const run = await host(t, virtual);
  const result = run("exec", options);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '"loaded"\n');
});

test("resource checks use host resolution without claiming to verify virtual modules", async t => {
  const run = await host(t, virtual);
  assert.equal(run("validate", options).status, 0);
  const result = run("validate", options, "--resources");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot statically verify.*host:step/);
});

test("resource checks honor a host-resolved local file without loading it", async t => {
  const run = await host(t, {
    ...virtual,
    "loader.mjs": loader.replace('"host:step", format:', 'new URL("./step.js", context.parentURL).href, format:'),
    "step.js": 'throw Error("unexpected import")',
  });
  const result = run("validate", options, "--resources");
  assert.equal(result.status, 0, result.stderr);
});

test("async host loaders can delegate CommonJS loading to Node", async t => {
  const run = await host(t, {
    "preload.mjs": 'import { register } from "node:module"; register("./async.mjs", import.meta.url);',
    "async.mjs": "export async function load(url, context, next) { return next(url, context); }",
    "workflow.xml": '<workflow><step id="c" src="./step.cjs"/><output>nodes.c</output></workflow>',
    "step.cjs": "module.exports = () => 42;",
  });
  const result = run("exec", "--import=./preload.mjs");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "42\n");
});
