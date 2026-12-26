import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNodeWorker } from '../dist/adapters/node/worker.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { WorkerManager } from '../dist/workers/manager.js';

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function environment() {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-res-'));
  const env = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
  return { dir, env };
}

function request(path, name, timeoutMs = 5000) {
  return {
    artifact: { id: name, kind: 'code', path },
    kind: 'code',
    snapshot: { scopes: [], states: [{}], returns: {}, args: [], inputs: {} },
    identity: { kind: 'code', name, scopes: [] },
    timeoutMs,
  };
}

test('completed invocations release listeners, leases, and execution environments', async () => {
  const { dir, env } = await environment();
  const artifact = join(dir, 'cell.mjs');
  await writeFile(artifact, 'export default () => 1;\n');
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1 });
  const controller = new AbortController();
  const beforeAbort = getEventListeners(controller.signal, 'abort').length;
  for (let index = 0; index < 20; index += 1) {
    const response = await manager.invoke(request(artifact, 'cell'), controller.signal);
    assert.equal(response.result, 1);
  }
  const inspection = manager.inspect();
  assert.equal(inspection.busyCount, 0);
  assert.equal(inspection.queuedCount, 0);
  assert.equal(inspection.workerCount, 1);
  assert.equal(inspection.activeExecutionEnvironments, 0);
  assert.equal(inspection.drainingExecutionEnvironments, 0);
  assert.equal(inspection.executionEnvironmentsCreated, 20);
  assert.equal(getEventListeners(controller.signal, 'abort').length, beforeAbort);
  const pid = inspection.workers[0]?.pid;
  await manager.close();
  assert.equal(manager.inspect().workerCount, 0);
  assert.equal(manager.inspect().queuedCount, 0);
  assert.equal(manager.inspect().activeExecutionEnvironments, 0);
  assert.equal(manager.inspect().drainingExecutionEnvironments, 0);
  if (pid) assert.equal(alive(pid), false);
});

test('timeout, cancellation, and crash leave no worker capacity reservation', async () => {
  const { dir, env } = await environment();
  const hang = join(dir, 'hang.mjs');
  const crash = join(dir, 'crash.mjs');
  const ok = join(dir, 'ok.mjs');
  await writeFile(hang, 'export default () => new Promise(() => { setInterval(() => {}, 1000); });\n');
  await writeFile(crash, 'export default () => process.exit(1);\n');
  await writeFile(ok, 'export default () => 2;\n');
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1 });
  await assert.rejects(() => manager.invoke(request(hang, 'hang', 120)), /timed out/);
  assert.equal((await manager.invoke(request(ok, 'ok'))).result, 2);
  const controller = new AbortController();
  const running = manager.invoke(request(hang, 'hang'), controller.signal);
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(() => running, /cancel/i);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal((await manager.invoke(request(ok, 'ok'))).result, 2);
  await assert.rejects(() => manager.invoke(request(crash, 'crash')), /exited unexpectedly|Worker/);
  assert.equal((await manager.invoke(request(ok, 'ok'))).result, 2);
  const inspection = manager.inspect();
  assert.equal(inspection.busyCount, 0);
  assert.equal(inspection.queuedCount, 0);
  assert.equal(inspection.activeExecutionEnvironments, 0);
  assert.equal(inspection.peakWorkers <= 1, true);
  const pids = inspection.workers.map((item) => item.pid).filter(Boolean);
  await manager.close();
  for (const pid of pids) assert.equal(alive(pid), false);
});

test('one hundred sequential invocations stay within worker capacity', async () => {
  const { dir, env } = await environment();
  const artifact = join(dir, 'cell.mjs');
  await writeFile(artifact, 'export default (wf) => (wf.getState("n") ?? 0) + 1;\n');
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1 });
  for (let index = 0; index < 100; index += 1) {
    const response = await manager.invoke(request(artifact, 'cell'));
    assert.equal(response.result, 1);
  }
  const inspection = manager.inspect();
  assert.equal(inspection.createdCount, 1);
  assert.equal(inspection.peakWorkers, 1);
  assert.equal(inspection.executionEnvironmentsCreated, 100);
  assert.equal(inspection.activeExecutionEnvironments, 0);
  assert.equal(inspection.drainingExecutionEnvironments, 0);
  assert.equal(inspection.queuedCount, 0);
  await manager.close();
  assert.equal(manager.inspect().workerCount, 0);
});
