import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createNodeWorker } from "../dist/adapters/node/worker.js";
import { EnvironmentManager } from "../dist/resources/manager.js";
import { resolveResources } from "../dist/resources/resolver.js";
import { WorkerManager } from "../dist/workers/manager.js";

const count = Number(process.argv[2] ?? 100);
const mode = process.argv[3] ?? "sequential";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function rss(pid) {
  if (!pid) return null;
  try {
    return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) * 1024;
  } catch {
    return null;
  }
}

const dir = await mkdtemp(join(tmpdir(), "orcell-stress-"));
const env = await new EnvironmentManager(undefined, join(dir, ".workflow")).prepare(resolveResources({ lang: "javascript" }));
const artifact = join(dir, "cell.mjs");
const hang = join(dir, "hang.mjs");
const crash = join(dir, "crash.mjs");
await writeFile(artifact, "export default () => 1;\n");
await writeFile(hang, "export default () => new Promise(() => { setInterval(() => {}, 1000); });\n");
await writeFile(crash, "export default () => process.exit(1);\n");

const maxWorkers = mode === "concurrent" || mode === "parallel" ? 2 : 1;
const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers });
const base = {
  kind: "code",
  snapshot: { scopes: [], states: [{}], returns: {}, args: [], inputs: {} },
  timeoutMs: 5000,
};

let completed = 0;
let failures = 0;
const started = Date.now();

async function invoke(path, name, timeoutMs = 5000, signal) {
  return manager.invoke({
    ...base,
    artifact: { id: name, kind: "code", path },
    identity: { kind: "code", name, scopes: [] },
    timeoutMs,
  }, signal);
}

if (mode === "sequential") {
  for (let index = 0; index < count; index += 1) {
    const response = await invoke(artifact, "cell");
    if (response.ok && response.result === 1) completed += 1;
    else failures += 1;
  }
} else if (mode === "concurrent" || mode === "parallel") {
  const batch = [];
  for (let index = 0; index < count; index += 1) {
    batch.push(invoke(artifact, `cell-${index}`).then((response) => {
      if (response.ok && response.result === 1) completed += 1;
      else failures += 1;
    }));
    if (batch.length >= maxWorkers) await Promise.all(batch.splice(0, batch.length));
  }
  await Promise.all(batch);
} else if (mode === "retry") {
  for (let index = 0; index < count; index += 1) {
    const failed = await invoke(hang, "hang", 40).catch((error) => error);
    if (!(failed instanceof Error)) failures += 1;
    const response = await invoke(artifact, "cell");
    if (response.ok) completed += 1;
    else failures += 1;
  }
} else if (mode === "cancel") {
  for (let index = 0; index < count; index += 1) {
    const controller = new AbortController();
    const running = invoke(hang, "hang", 5000, controller.signal);
    setTimeout(() => controller.abort(), 10);
    await running.catch(() => undefined);
    const response = await invoke(artifact, "cell");
    if (response.ok) completed += 1;
    else failures += 1;
  }
} else if (mode === "timeout") {
  for (let index = 0; index < count; index += 1) {
    await invoke(hang, "hang", 40).catch(() => undefined);
    const response = await invoke(artifact, "cell");
    if (response.ok) completed += 1;
    else failures += 1;
  }
} else if (mode === "crash") {
  for (let index = 0; index < count; index += 1) {
    await invoke(crash, "crash").catch(() => undefined);
    const response = await invoke(artifact, "cell");
    if (response.ok) completed += 1;
    else failures += 1;
  }
} else {
  throw new Error(`Unknown stress mode '${mode}'`);
}

const inspection = manager.inspect();
const pid = inspection.workers[0]?.pid;
const report = {
  mode,
  requested: count,
  completed,
  failures,
  elapsedMs: Date.now() - started,
  workerCount: inspection.workerCount,
  executionEnvironmentsCreated: inspection.executionEnvironmentsCreated,
  activeExecutionEnvironments: inspection.activeExecutionEnvironments,
  drainingExecutionEnvironments: inspection.drainingExecutionEnvironments,
  peakWorkers: inspection.peakWorkers,
  peakExecutionEnvironments: inspection.peakExecutionEnvironments,
  queuedCount: inspection.queuedCount,
  recycleCount: inspection.recycleCount,
  createdCount: inspection.createdCount,
  hostRss: process.memoryUsage().rss,
  hostHeap: process.memoryUsage().heapUsed,
  workerRss: rss(pid),
};
await manager.close();
report.closedWorkerCount = manager.inspect().workerCount;
report.residualWorker = pid ? alive(pid) : false;
console.log(JSON.stringify(report));
if (
  failures > 0
  || report.closedWorkerCount !== 0
  || report.residualWorker
  || report.activeExecutionEnvironments !== 0
  || report.drainingExecutionEnvironments !== 0
  || report.queuedCount !== 0
) process.exit(1);
