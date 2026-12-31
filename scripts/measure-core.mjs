// Run after build with node --expose-gc scripts/measure-core.mjs.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkflow, validateWorkflow, runWorkflow } from "orcell";
import { replayRunEvents } from "orcell/events";

const source = "examples/sequential/workflow.xml";
const dir = await mkdtemp(join(tmpdir(), "core-"));
const logPath = join(dir, "run.jsonl");
const results = { node: process.version };
const heap = () => {
  global.gc();
  return +(process.memoryUsage().heapUsed / 1048576).toFixed(2);
};
async function measure(name, count, fn) {
  const samples = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  results[name] = +samples.sort((a,b) => a-b)[Math.floor(count / 2)].toFixed(3);
}
try {
  for (const args of [["--help"], ["validate", source]]) {
    await measure(args[0], 15, () => execFileSync(process.execPath, ["bin/orcell.mjs", ...args]));
  }
  const validate = () => validateWorkflow(source);
  const build = () => buildWorkflow(source, dir);
  await measure("firstValidate", 1, validate);
  const { entryPath } = await build();
  await runWorkflow(entryPath, {}, { logPath });
  const run = () => runWorkflow(entryPath);
  const replay = () => replayRunEvents(logPath);
  await measure("validation", 200, validate);
  await measure("build", 100, build);
  await measure("execution", 500, run);
  await measure("replay", 200, replay);
  results.heap = [heap()];
  for (let i = 0; i < 3; i++) {
    for (let n = 0; n < 500; n++) {
      await validate();
      await run();
      await replay();
    }
    results.heap.push(heap());
  }
  results.peakMiB = +(process.resourceUsage().maxRSS / 1024).toFixed(2);
  console.log(JSON.stringify(results));
} finally {
  await rm(dir, { recursive: true, force: true });
}
