import assert from "node:assert/strict";
import test from "node:test";
import { architectureIssues, contractDiff, coreLines, publicDeclarations } from "../scripts/check-architecture.mjs";
import { buildGraph } from "../scripts/repository-map.mjs";

const grammar = `
const coreAttributes = { workflow: {}, scope: {}, step: {}, input: {}, output: {} };
export const CORE_ELEMENTS = new Set(Object.keys(coreAttributes));
`;
const names = file => file === "src/compiler/steps.ts" ? ["run"] : [];
const fixture = {
  "src/language/syntax.ts": grammar,
  "src/compiler/steps.ts": 'import "../../src/kernel/data.js"; export function run() {}',
  "src/compiler/root.xml": '<workflow><step src="./steps.js" export="run"/></workflow>',
  "src/cli/exec.xml": '<workflow><scope src="../compiler/root.xml"/></workflow>',
  "src/kernel/data.ts": 'import type { ValidateFunction } from "ajv";',
};

test("accepts compiler and CLI composition, Kernel type imports, and disabled references", () => {
  const files = {
    ...fixture,
    "src/compiler/root.xml": '<workflow><comment disabled="true"><scope src="./missing.xml"/></comment>'
      + '<comment><step src="./steps.js" export="run"/></comment></workflow>',
  };
  assert.deepEqual(architectureIssues(buildGraph(new Map(Object.entries(files))), names), []);
});

test("reports layer violations, XML dependencies, grammar drift and broken workflow references", () => {
  const files = {
    ...fixture,
    "src/language/syntax.ts": grammar.replace("scope: {}", "scope: {}, extra: {}"),
    "src/language/model.ts": 'export * from "../kernel/data.js";',
    "src/kernel/data.ts": 'export * from "../cli.js"; import("@xmldom/xmldom");',
    "src/cli.ts": "export const cli = true;",
    "src/compiler/root.xml": '<workflow><scope src="./missing.xml"/><scope src="./root.xml"/>'
      + '<step src="./steps.js" export="missing"/></workflow>',
  };
  const issues = architectureIssues(buildGraph(new Map(Object.entries(files))), names).join("\n");
  assert.match(issues, /language cannot depend on src\/kernel\/data.ts/);
  assert.match(issues, /kernel cannot depend on src\/cli.ts/);
  assert.match(issues, /Kernel dependency reaches the XML parser/);
  assert.match(issues, /expected core tags .* found .*extra/);
  assert.match(issues, /missing or non-package workflow reference "\.\/missing.xml"/);
  assert.match(issues, /cyclic workflow reference/);
  assert.match(issues, /no value export missing/);
});

test("declaration comparison reports signature changes and ignores function body edits", () => {
  const config = JSON.stringify({ compilerOptions: { rootDir: "src", outDir: "dist" } });
  const manifest = { exports: { ".": { types: "./dist/index.d.ts" } } };
  const declarations = source => publicDeclarations(new Map([
    ["tsconfig.json", config],
    ["src/index.ts", 'export { run } from "./run.js";'],
    ["src/run.ts", source],
  ]), manifest);
  const before = declarations("export function run(input: string) { return input; }");
  const implementation = declarations("export function run(input: string) { return input.trim(); }");
  const changed = declarations("export function run(input: number) { return input; }");
  assert.equal(contractDiff(before, implementation), "");
  const diff = contractDiff(before, changed);
  assert.match(diff, /-export declare function run\(input: string\): string/);
  assert.match(diff, /\+export declare function run\(input: number\): number/);
  assert.equal(coreLines(new Map([["src/a.ts", "one\ntwo"], ["src/b.xml", "one\n"], ["tests/x.ts", "one"]])), 3);
});
