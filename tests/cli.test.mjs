import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/orcell.mjs", import.meta.url));
const file = "test #1.xml";

async function workspace(t, body = "", modules = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "orcell cli-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(modules)) {
    await writeFile(join(cwd, name), source);
  }
  await writeFile(join(cwd, file), `<workflow>${body}</workflow>`);
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, encoding: "utf8", timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    return result;
  }
  return { cwd, run };
}

function logPath(stderr) {
  const line = stderr.match(/^Log: (.+)$/m);
  assert.ok(line, stderr);
  return line[1];
}

test("validate and build do not evaluate steps, expressions or external imports", async t => {
  const { cwd, run } = await workspace(t, `
    <step src="./workspace-25.mjs" />
    <step src="./missing.mjs"/>
    <output>Promise.reject(new Error("ran"))</output>`, {
      "workspace-25.mjs": `import { writeFileSync } from "node:fs";
      writeFileSync("unexpected", "");
      export default () => 42;`
    });
  const valid = run("validate", file);
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual((await readdir(cwd)).sort(), [file, "workspace-25.mjs"].sort());
  const build = run("build", file);
  assert.equal(build.status, 0, build.stderr);
  const path = build.stdout.trim();
  assert.equal(
    await realpath(dirname(dirname(path))),
    await realpath(join(cwd, ".workflow")),
  );
  assert.match(await readFile(path, "utf8"), /export default async function/);
  assert.deepEqual((await readdir(cwd)).sort(), [".workflow", file, "workspace-25.mjs"].sort());
});

test("validate reports malformed XML, structural, expression and inline source errors", async t => {
  const { cwd, run } = await workspace(t);
  for (const [source, expected] of [
    ["<workflow>", /./],
    ["<workflow><step/></workflow>", /:1:\d+.*step/],
    ["<workflow><output>1 +</output></workflow>", /Invalid expression/],
    ['<workflow><step id="bad">export default (</step></workflow>', /inline source/],
  ]) {
    await writeFile(join(cwd, file), source);
    const result = run("validate", file);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expected);
  }
  assert.deepEqual(await readdir(cwd), [file]);
});

test("exec maps positional strings by declaration order and status replays the saved run", async t => {
  const { run } = await workspace(t, `
    <input name="first"/><input name="second">"fallback"</input>
    <output>[input.first, input.second]</output>`);
  const result = run("exec", file, "42");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["42", "fallback"]);
  const path = logPath(result.stderr);
  const status = run("status", path);
  assert.equal(status.status, 0, status.stderr);
  const snapshot = JSON.parse(status.stdout);
  assert.equal(snapshot.status, "completed");
  assert.ok(!("output" in snapshot.terminal));
  assert.deepEqual(JSON.parse(run("status", path, "--run-id", snapshot.runId).stdout), snapshot);
  assert.equal(run("status", path, "--run-id", "missing").status, 1);
  const literal = run("exec", file, "--", "--input", "-4");
  assert.deepEqual(JSON.parse(literal.stdout), ["--input", "-4"]);
});

test("exec preserves JSON types and only records values on request", async t => {
  const { run } = await workspace(t, `
    <input name="__proto__"/><input name="v"/>
    <output>[input.__proto__, input.v]</output>`);
  const result = run("exec", file, "--include-values", "--input",
    '{"__proto__":false,"v":[4,null,{"a":1}]}');
  assert.equal(result.status, 0, result.stderr);
  const value = [false, [4, null, { a: 1 }]];
  assert.deepEqual(JSON.parse(result.stdout), value);
  const snapshot = JSON.parse(run("status", logPath(result.stderr)).stdout);
  assert.deepEqual(snapshot.terminal.output, value);
});

test("usage errors return 2, including unsupported alias and run", async t => {
  const { run, cwd } = await workspace(t);
  assert.equal(run("--help").status, 0);
  for (const args of [
    [], ["alias", "a", file], ["run", "a"], ["validate", file, "extra"],
    ["exec", file, "extra"], ["exec", file, "--bad"], ["exec", file, "--input", "{"],
    ["exec", file, "--input", "[]"], ["exec", file, "a", "--input", "{}"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Usage: orcell/);
  }
  assert.deepEqual(await readdir(cwd), [file]);
});

test("exec failure exits 1 and leaves a replayable failed run", async t => {
  const { run } = await workspace(t, `<step src="./workspace-26.mjs" />`, {
      "workspace-26.mjs": `export default () => { throw new Error("broken"); }`
    });
  const result = run("exec", file);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /broken/);
  const snapshot = JSON.parse(run("status", logPath(result.stderr)).stdout);
  assert.equal(snapshot.status, "failed");
  assert.equal(snapshot.nodes[0].firstError, "broken");
});

for (const mode of ["exec", "artifact"]) {
  test(`${mode} SIGINT waits for cleanup, records cancellation and exits 130`, {
    skip: process.platform === "win32",
  }, async t => {
    const { cwd, run } = await workspace(t, `<step src="./workspace-27.mjs" />`, {
        "workspace-27.mjs": `import { retain } from ${JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href)};
      import { writeFile } from "node:fs/promises";
      export default () => {
        const timer = setInterval(() => {}, 1000);
        retain(async () => {
          clearInterval(timer);
          await writeFile("closed", "ok");
        });
        console.log("ready");
      }`
      });
    const cmd = mode === "exec" ? [cli, "exec", file] : [run("build", file).stdout.trim()];
    const child = spawn(process.execPath, cmd, {
      cwd, timeout: 10000, killSignal: "SIGKILL",
    });
    let stderr = "";
    let stdout = "";
    let sent = false;
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => {
      stderr += chunk;
      if (!sent && stderr.includes("ready")) {
        sent = true;
        child.kill("SIGINT");
      }
    });
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(code, 130, stderr);
    assert.ok(sent);
    assert.equal(stdout, "");
    assert.equal(await readFile(join(cwd, "closed"), "utf8"), "ok");
    const snapshot = JSON.parse(run("status", logPath(stderr)).stdout);
    assert.equal(snapshot.status, "cancelled");
    assert.equal(snapshot.console[0].text, "ready");
    assert.equal(snapshot.resources.at(-1).type, "resource.released");
  });
}

test("exec reserves stdout for one JSON result and keeps console diagnostics", async t => {
  const { run } = await workspace(t,
    '<step id="x" src="./log.mjs"/><output>nodes.x</output>', {
      "log.mjs": `import { info } from "node:console";
        console.log("loaded");
        export default () => {
          info("start"); console.debug("detail"); console.warn("warning"); console.error("error");
          return "one\\ntwo";
        };`,
    });
  const result = run("exec", file);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify("one\ntwo") + "\n");
  assert.match(result.stderr, /loaded\nstart\ndetail\nwarning\nerror/);
  const snapshot = JSON.parse(run("status", logPath(result.stderr)).stdout);
  assert.equal(snapshot.terminal.type, "workflow.completed");
  assert.ok(snapshot.console.some(e => e.level === "info" && e.text === "start"));
});

test("a thrown CancellationError without cancellation remains a workflow failure", async t => {
  const { run } = await workspace(t, '<step src="./fail.mjs"/>', {
    "fail.mjs": `import { CancellationError } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
      export default () => { throw new CancellationError(); }`,
  });
  const result = run("exec", file);
  assert.equal(result.stdout, "");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(run("status", logPath(result.stderr)).stdout).terminal.type, "workflow.failed");
});

test("exec distinguishes omitted results from user data and workflow failure", async t => {
  const empty = await workspace(t);
  const completed = empty.run("exec", file);
  assert.equal(completed.status, 0);
  assert.equal(JSON.parse(completed.stdout).$orcell, "omitted");
  const literal = await workspace(t, '<output>({ $orcell: "omitted" })</output>');
  assert.deepEqual(JSON.parse(literal.run("exec", file).stdout), {
    $orcell: "value", value: { $orcell: "omitted" },
  });
});

test("exec and status agree on unsupported nested values without a false failure", async t => {
  const { run } = await workspace(t, '<output>({ x: [new Date(0)] })</output>');
  const result = run("exec", file, "--include-values");
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.$orcell, "omitted");
  assert.match(value.reason, /Date/);
  const { terminal } = JSON.parse(run("status", logPath(result.stderr)).stdout);
  assert.equal(terminal.type, "workflow.completed");
  assert.equal(terminal.valuesOmitted, true);
  assert.equal(terminal.omissionReason, value.reason);
});

test("identical workflow definitions distinguish different loaded Step sources", async t => {
  const { cwd, run } = await workspace(t, '<step src="./value.mjs"/>');
  function snapshot() {
    const result = run("exec", file);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(run("status", logPath(result.stderr)).stdout);
  }
  await writeFile(join(cwd, "value.mjs"), "export default () => 1");
  const first = snapshot();
  await writeFile(join(cwd, "value.mjs"), "export default () => 2");
  const second = snapshot();
  assert.equal(first.definitionIdentity, first.programIdentity);
  assert.equal(first.definitionIdentity, second.definitionIdentity);
  assert.match(first.tasks[0].stepIdentity, /^[a-f0-9]{64}$/);
  assert.match(second.tasks[0].stepIdentity, /^[a-f0-9]{64}$/);
  assert.notEqual(first.tasks[0].stepIdentity, second.tasks[0].stepIdentity);
});

test("resource checks are opt-in, skip disabled Steps and never import modules", async t => {
  const { cwd, run } = await workspace(t, `
    <comment text="off" disabled="true"><step src="./missing.mjs"/></comment>
    <scope><comment text="on"><step src="./check #1.mjs"/></comment></scope>`, {
    "check #1.mjs": 'import { writeFileSync } from "node:fs"; writeFileSync("ran", ""); throw Error("ran");',
  });
  const valid = run("validate", file, "--resources");
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual((await readdir(cwd)).sort(), [file, "check #1.mjs"].sort());
  await writeFile(join(cwd, file), '<workflow><step src="./missing.mjs"/></workflow>');
  assert.equal(run("validate", file).status, 0);
  const missing = run("validate", file, "--resources");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT.*missing.mjs/);
  assert.equal(run("validate", file, "--resources", "extra").status, 2);
});

test("direct entries share CLI inputs and logs without rebuilding or reading XML", async t => {
  const { cwd, run } = await workspace(t, `
    <input name="v"/><step id="x" src="./read.mjs"><input name="v">input.v</input></step>
    <output>nodes.x</output>`, {
    "read.mjs": `import { getSignal } from "orcell/runtime";
      export default ({ v }) => { console.log("read"); return [v, getSignal().aborted]; };`,
  });
  const entry = run("build", file).stdout.trim();
  await rm(join(cwd, file));
  const direct = (...args) => spawnSync(process.execPath, [entry, ...args], {
    cwd, encoding: "utf8", timeout: 10000,
  });
  const first = direct("42");
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), ["42", false]);
  assert.match(first.stderr, /read/);
  const second = direct("--include-values", "--input", '{"v":42}');
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), [42, false]);
  const replay = JSON.parse(run("status", logPath(second.stderr)).stdout);
  assert.equal(replay.status, "completed");
  assert.deepEqual(replay.terminal.output, [42, false]);
  assert.equal(direct("--input", "{").status, 2);
  assert.equal(direct("too", "many").status, 2);
  assert.equal((await readdir(join(cwd, ".workflow"))).filter(f => f.startsWith("artifact-")).length, 1);
});

test("import is inert and a directly executed failed entry reports no result", async t => {
  const { cwd, run } = await workspace(t, '<step src="./broken.mjs"/>', {
    "broken.mjs": 'throw Error("step import failed");',
  });
  const entry = run("build", file).stdout.trim();
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.argv[2]));', "host", entry],
    { cwd, encoding: "utf8" });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stderr + imported.stdout, "");
  assert.equal((await readdir(join(cwd, ".workflow"))).length, 1);
  const failed = spawnSync(process.execPath, [entry], { cwd, encoding: "utf8", timeout: 10000 });
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /step import failed/);
  assert.equal(JSON.parse(run("status", logPath(failed.stderr)).stdout).status, "failed");
});
