import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { buildGraph, moduleOf, readRepository, relatedTests, root } from "./repository-map.mjs";

const runtimeTest = file => /^tests\/[^/]+\.test\.mjs$/.test(file);

export function selectTests(mode, selectors, files = readRepository()) {
  if (mode === "full" && selectors.length === 0) {
    return [...files.keys()].filter(runtimeTest).sort();
  }
  if (mode === "file" && selectors.length) {
    const tests = selectors.map(selector => normalize(selector));
    if (!tests.every(file => runtimeTest(file) && files.has(file))) {
      throw Error("Pass existing tests/*.test.mjs files. Run pnpm typecheck for type assertions.");
    }
    return [...new Set(tests)];
  }
  if (mode === "module" && selectors.length) {
    const names = selectors.map(selector => normalize(selector));
    const sources = [...files.keys()].filter(file => file.startsWith("src/") || file.startsWith("bin/"));
    const matches = selector => sources.filter(file => file === selector || moduleOf(file) === selector);
    for (const selector of names) {
      if (!matches(selector).length) throw Error(`Unknown source file or module: ${selector}`);
    }
    return relatedTests(buildGraph(files), names.flatMap(matches)).filter(runtimeTest);
  }
  throw Error("Use test:full, test:file <tests/*.test.mjs ...> or test:module <module|source file ...> [--built]");
}

export function testDiagnostics(output, succeeded) {
  const counts = [...output.matchAll(/^ℹ (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/gm)];
  const totals = Object.fromEntries(counts.map(([, key, count]) => [key, Number(count)]));
  const summary = totals.tests === undefined ? "" : [
    `${totals.pass ?? 0}/${totals.tests} passed`,
    ...["fail", "cancelled", "skipped", "todo"].filter(key => totals[key]).map(key => `${totals[key]} ${key}`),
  ].join(", ");
  if (succeeded) return summary || "Test run passed";
  const marker = [...output.matchAll(/^✖ failing tests:\s*$/gm)].at(-1);
  // Fall back to the original output for a startup error or an unfamiliar reporter.
  const detail = marker ? output.slice(marker.index).trimEnd() : output.trimEnd();
  return [summary, detail].filter(Boolean).join("\n");
}

export function runTests(tests, built = false) {
  if (!tests.length) throw Error("No runtime tests matched. Select a test file or use the full suite.");
  const log = join(mkdtempSync(join(tmpdir(), "orcell-tests-")), "test.log");
  const descriptor = openSync(log, "w", 0o600);
  const commands = [
    ...(!built ? [["pnpm", ["run", "build"]]] : []),
    [process.execPath, ["--test", "--test-reporter=spec", ...tests]],
  ];
  let result;
  let command;
  try {
    for (const [executable, args] of commands) {
      command = executable;
      result = spawnSync(command, args, { cwd: root, stdio: ["ignore", descriptor, descriptor],
        env: { ...process.env, FORCE_COLOR: "0" } });
      if (result.error || result.status !== 0) break;
    }
  } finally {
    closeSync(descriptor);
  }
  const output = readFileSync(log, "utf8");
  const status = result.status ?? 1;
  const succeeded = status === 0;
  const diagnostic = command === "pnpm" ? output.trimEnd() : testDiagnostics(output, succeeded);
  const diagnosticOutput = succeeded ? console.log : console.error;
  if (result.error) diagnosticOutput(result.error.message);
  if (result.signal) diagnosticOutput(`Test command terminated by ${result.signal}`);
  if (diagnostic) diagnosticOutput(diagnostic);
  diagnosticOutput(`Full output: ${log}`);
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    process.exitCode = runTests(selectTests(mode, args.filter(arg => arg !== "--built")), args.includes("--built"));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
