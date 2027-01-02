// Build each checkout first. Pass label=checkout arguments. Raw JSONL goes
// to stdout so runs can be saved separately and compared without remeasurement.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.argv[2] === "--sample") {
  const [checkout, mode, fixture, expected, limit] = process.argv.slice(3);
  const load = file => import(pathToFileURL(join(checkout, "dist", file)));
  let run;
  if (mode === "replay") {
    const { replayRunEvents } = await load("events.js");
    run = path => replayRunEvents(path, { limit: Number(limit) });
  } else {
    const { buildWorkflow } = await load("index.js");
    run = path => buildWorkflow(path, join(fixture, "out"));
  }
  const warm = await run(join(fixture, mode === "replay" ? "warm.jsonl" : "warm.xml"));
  if (mode === "build") await rm(warm.directory, { recursive: true });
  global.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  const start = performance.now();
  const result = await run(join(fixture, mode === "replay" ? "events.jsonl" : "root.xml"));
  const ms = performance.now() - start;
  const heapAfter = process.memoryUsage().heapUsed;
  const peakRss = process.resourceUsage().maxRSS * 1024;
  global.gc();
  const heapRetained = process.memoryUsage().heapUsed;
  if (mode === "replay") {
    assert.equal(result.sequence, Number(expected));
    assert.equal(result.history.length, Math.min(Number(expected), Number(limit)));
    assert.equal(result.status, "completed");
  } else {
    const [children, schemas] = expected.split(",").map(Number);
    const files = await readdir(result.directory);
    assert.equal(files.filter(file => file.startsWith("child-")).length, children);
    assert.equal(files.filter(file => file.startsWith("schema-")).length, schemas);
    await rm(result.directory, { recursive: true });
  }
  console.log(JSON.stringify({ ms, heapBefore, heapAfter, heapRetained, peakRss }));
} else {
  const entries = process.argv.slice(2).map(arg => {
    const equals = arg.indexOf("=");
    assert.ok(equals > 0, "Expected label=checkout");
    return [arg.slice(0, equals), resolve(arg.slice(equals + 1))];
  });
  assert.ok(entries.length, "Pass at least one label=checkout argument");
  const dir = await mkdtemp(join(tmpdir(), "orcell-scale-"));
  const driver = fileURLToPath(import.meta.url);
  const cases = [];
  try {
    for (const layout of ["repeated-child", "shared-schema", "distinct-schemas"]) {
      for (const size of [10, 100, 500]) {
        const fixture = join(dir, layout, String(size));
        await mkdir(fixture, { recursive: true });
        await writeFile(join(fixture, "shared.json"), '{"type":"integer"}');
        await writeFile(join(fixture, "warm.xml"),
          '<workflow><output schema="./shared.json">0</output></workflow>');
        const count = layout === "repeated-child" ? 1 : size;
        const distinct = layout === "distinct-schemas";
        for (let i = 0; i < count; i++) {
          const schema = distinct ? `schema-${i}.json` : "shared.json";
          if (distinct) await writeFile(join(fixture, schema), JSON.stringify({ type: "integer", minimum: i }));
          await writeFile(join(fixture, `child-${i}.xml`),
            `<workflow><output schema="./${schema}">${i}</output></workflow>`);
        }
        const steps = Array.from({ length: size }, (_, i) => `<scope src="./child-${i % count}.xml"/>`);
        await writeFile(join(fixture, "root.xml"), `<workflow>${steps.join("\n")}</workflow>`);
        cases.push({ mode: "build", layout, size, fixture, expected: `${count},${distinct ? count : 1}` });
      }
    }
    for (const size of [1000, 10000, 100000]) {
      const fixture = join(dir, "replay", String(size));
      await mkdir(fixture, { recursive: true });
      function log(count) {
        return Array.from({ length: count }, (_, i) => JSON.stringify({
          schemaVersion: 2, runId: "bench", sequence: i + 1,
          type: i === 0 ? "workflow.started" : i === count - 1 ? "workflow.completed" : "stdout",
          text: "benchmark payload ".repeat(5),
        })).join("\n") + "\n";
      }
      await writeFile(join(fixture, "warm.jsonl"), log(10));
      await writeFile(join(fixture, "events.jsonl"), log(size));
      for (const limit of ["64", "Infinity"]) {
        cases.push({ mode: "replay", layout: limit, size, fixture, expected: String(size), limit });
      }
    }
    for (let sample = 1; sample <= 3; sample++) {
      for (const { mode, layout, size, fixture, expected, limit = "" } of cases) {
        for (const [label, checkout] of entries) {
          const measures = execFileSync(process.execPath,
            ["--expose-gc", driver, "--sample", checkout, mode, fixture, expected, limit],
            { encoding: "utf8", timeout: 120_000 });
          console.log(JSON.stringify({ label, mode, layout, size, sample, node: process.version, ...JSON.parse(measures) }));
        }
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
