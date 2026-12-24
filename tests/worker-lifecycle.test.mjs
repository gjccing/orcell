import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNodeWorker } from '../dist/adapters/node/worker.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { WorkerManager } from '../dist/workers/manager.js';

async function environment() {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-wl-'));
  const env = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
  return { dir, env };
}

function request(path, name) {
  return {
    artifact: { id: name, kind: 'code', path },
    kind: 'code',
    snapshot: { scopes: [], states: [{}], returns: {}, args: [], inputs: {} },
    identity: { kind: 'code', name, scopes: [] },
    timeoutMs: 5000,
  };
}

test('worker module state resets and idle workers recycle at the invocation bound', async () => {
  const { dir, env } = await environment();
  const artifact = join(dir, 'cell.mjs');
  await writeFile(artifact, 'let n = 0; export default () => { n += 1; return n; };\n');
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1, maxInvocations: 3 });
  const first = await manager.invoke(request(artifact, 'cell'));
  const second = await manager.invoke(request(artifact, 'cell'));
  assert.equal(first.result, 1);
  assert.equal(second.result, 1);
  const before = manager.inspect();
  const pid = before.workers[0]?.pid;
  const third = await manager.invoke(request(artifact, 'cell'));
  assert.equal(third.result, 1);
  const after = manager.inspect();
  assert.equal(after.recycleCount, 1);
  assert.equal(after.lastRecycleReason, 'invocation-limit');
  assert.equal(after.createdCount, 1);
  assert.equal(after.workerCount, 0);
  assert.equal(after.peakWorkers <= 1, true);
  const next = await manager.invoke(request(artifact, 'cell'));
  assert.equal(next.result, 1);
  assert.equal(manager.inspect().createdCount, 2);
  assert.notEqual(manager.inspect().workers[0]?.pid, pid);
  await manager.close();
  assert.equal(manager.inspect().workerCount, 0);
});

test('recycling an idle worker does not drop a pending acquisition', async () => {
  const { dir, env } = await environment();
  const artifact = join(dir, 'slow.mjs');
  await writeFile(artifact, 'export default async () => { await new Promise((resolve) => setTimeout(resolve, 40)); return 1; };\n');
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1, maxInvocations: 1 });
  const first = manager.invoke(request(artifact, 'slow'));
  const second = manager.invoke(request(artifact, 'slow'));
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((item) => item.result), [1, 1]);
  assert.equal(manager.inspect().recycleCount >= 1, true);
  assert.equal(manager.inspect().peakWorkers <= 1, true);
  await manager.close();
});
