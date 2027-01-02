import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildGraph, describe } from "../scripts/repository-map.mjs";
import { classify } from "../scripts/review-scope.mjs";
import { selectTests, testDiagnostics } from "../scripts/test-runner.mjs";

const files = new Map(Object.entries({
  "package.json": JSON.stringify({ name: "orcell", exports: { ".": { types: "./dist/index.d.ts" } } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { rootDir: "src", outDir: "dist" } }),
  "src/index.ts": 'export { run } from "./compiler/steps.js";',
  "src/compiler/steps.ts": 'export function run(input: string) { return input; }',
  "src/compiler/compile.xml": '<workflow><step src="./steps.js" export="run"/></workflow>',
  "src/cli/build.xml": '<workflow><scope src="../compiler/compile.xml"/></workflow>',
  "tests/compiler.test.mjs": 'import { run } from "../dist/compiler/steps.js";',
  "tests/bootstrap.test.mjs": "",
  "tests/unrelated.test.mjs": "",
}));

const graph = buildGraph(files);
function modified(file, text) {
  return buildGraph(new Map([...files, [file, text]]));
}

test("L1 documentation review needs no runtime test and local selection accepts an explicit file", () => {
  const report = classify(graph, graph, ["docs/repository-map.md"]);
  assert.equal(report.level, "L1");
  assert.deepEqual(report.tests, []);
  assert.deepEqual(report.checks, []);
  assert.deepEqual(selectTests("file", ["tests/compiler.test.mjs"], files), ["tests/compiler.test.mjs"]);
});

test("L2 implementation review links workflow callers, Step exports and focused tests", () => {
  const target = "src/compiler/steps.ts";
  const current = modified(target, 'export function run(input: string) { return input.trim(); }');
  const report = classify(graph, current, [target]);
  assert.equal(report.level, "L2");
  assert.ok(report.modules.includes("compiler"));
  assert.ok(report.dependents.includes("src/compiler/compile.xml"));
  assert.ok(report.tests.includes("tests/compiler.test.mjs"));
  assert.ok(!report.tests.includes("tests/unrelated.test.mjs"));
  assert.deepEqual(selectTests("module", [target], files), report.tests);
  assert.deepEqual(describe(graph, "steps", "src/compiler/compile.xml").map(edge => [edge.target, edge.export, edge.line]),
    [[target, "run", 1]]);
  assert.deepEqual(describe(graph, "workflows", "cli").map(edge => edge.target), ["src/compiler/compile.xml"]);
  assert.ok(describe(graph, "reverse", target).some(edge => edge.file === "src/compiler/compile.xml"));
  assert.ok(describe(graph, "related", target).tests.includes("tests/compiler.test.mjs"));
});

test("L3 review identifies public declaration, dependency and syntax changes", () => {
  const target = "src/compiler/steps.ts";
  const current = modified(target, 'export function run(input: number) { return input; }');
  const report = classify(graph, current, [target, "pnpm-lock.yaml", "src/language/syntax.ts"]);
  assert.equal(report.level, "L3");
  assert.deepEqual(new Set(report.sensitive), new Set(["Public API", "Dependency", "XML Syntax"]));
  assert.deepEqual(report.declarationChanges, ["dist/compiler/steps.d.ts"]);
  assert.ok(report.checks.includes("test:full"));
});

test("unknown paths, deleted sources and mixed index/worktree changes raise the review level", () => {
  for (const [paths, missing, splitIndex] of [
    [["new.config"], [], []],
    [["scripts/deleted.mjs"], ["scripts/deleted.mjs"], []],
    [["package.json"], [], ["package.json"]],
  ]) {
    assert.equal(classify(graph, graph, paths, missing, splitIndex).level, "L3");
  }
});

test("diagnostics preserve a real failure location and complete multiline error", () => {
  const directory = mkdtempSync(join(tmpdir(), "orcell-test-diagnostics-"));
  try {
    const fixture = join(directory, "failure.test.mjs");
    writeFileSync(fixture, [
      'import test from "node:test";',
      'test("passing fixture", () => {});',
      'test("failing fixture", () => { throw Error("first line\\nsecond line"); });',
    ].join("\n"));
    const failed = spawnSync(process.execPath, ["--test", "--test-reporter=spec", fixture],
      { encoding: "utf8", env: { ...process.env, FORCE_COLOR: "0", NODE_TEST_CONTEXT: undefined } });
    assert.equal(failed.status, 1);
    const summary = testDiagnostics(failed.stdout + failed.stderr, false);
    assert.match(summary, /1\/2 passed, 1 fail/);
    assert.match(summary, /failing fixture/);
    assert.match(summary, /failure\.test\.mjs:3:\d+/);
    assert.match(summary, /first line\n\s*second line/);
    assert.doesNotMatch(summary, /passing fixture/);
    assert.match(failed.stdout, /passing fixture/);
    assert.equal(testDiagnostics("✔ passing fixture\nℹ tests 1\nℹ pass 1\n", true), "1/1 passed");
    assert.equal(testDiagnostics("runner exited before reporting", false), "runner exited before reporting");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
