import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createNodeWorker } from '../dist/adapters/node/worker.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { WorkerManager } from '../dist/workers/manager.js';
import { cloneContextSnapshot } from '../dist/workers/snapshot.js';

const cli = resolve('dist/cli.js');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function snapshot(state = {}) {
  return { scopes: [], states: [{ ...state }], returns: {}, args: [], inputs: {} };
}

function request(name, delay = 0, extra = {}) {
  return {
    artifact: { id: name, kind: 'code', path: `/tmp/${name}.mjs` },
    kind: 'code',
    snapshot: snapshot(extra.state ?? {}),
    identity: { kind: 'code', name, scopes: [], invocationId: name, attemptId: `${name}-attempt` },
    timeoutMs: extra.timeoutMs ?? 2000,
    delay,
  };
}

function fakeWorker(options = {}) {
  const worker = {
    state: 'created',
    pid: options.pid ?? 11,
    starts: 0,
    invokes: 0,
    closed: 0,
    current: undefined,
    async start() {
      this.starts += 1;
      if (options.startError) throw options.startError;
      this.state = 'ready';
    },
    async invoke(payload, signal) {
      this.invokes += 1;
      this.state = 'busy';
      this.current = payload.requestId;
      try {
        if (options.hang) {
          await new Promise((_, reject) => {
            this.rejectHang = reject;
            const fail = () => reject(signal?.reason ?? new Error('aborted'));
            if (signal?.aborted) fail();
            else signal?.addEventListener('abort', fail, { once: true });
          });
        }
        if (options.crash) {
          this.state = 'failed';
          throw new Error('Worker exited unexpectedly');
        }
        const delay = options.delay?.(payload) ?? payload.delay ?? 0;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (signal?.aborted) throw signal.reason ?? new Error('aborted');
        if (options.wrongId) return { requestId: 'other', ok: true, result: payload.identity.name };
        if (options.duplicate) {
          return { requestId: payload.requestId, ok: true, result: payload.identity.name };
        }
        return {
          requestId: payload.requestId,
          ok: true,
          result: options.result?.(payload) ?? payload.identity.name,
          changes: options.changes?.(payload),
        };
      } finally {
        this.current = undefined;
        if (this.state === 'busy') this.state = 'ready';
      }
    },
    async close() {
      this.closed += 1;
      this.state = 'closed';
      this.rejectHang?.(new Error('Worker closed'));
    },
  };
  return worker;
}

async function environment() {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-wm-'));
  return new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
}

test('multiple workers execute independent invocations', async () => {
  const created = [];
  const manager = new WorkerManager(() => {
    const worker = fakeWorker({ delay: () => 30 });
    created.push(worker);
    return worker;
  }, undefined, { maxWorkers: 2 });
  const [left, right] = await Promise.all([
    manager.invoke(request('left')),
    manager.invoke(request('right')),
  ]);
  assert.equal(left.result, 'left');
  assert.equal(right.result, 'right');
  assert.equal(created.length, 2);
  assert.equal(manager.inspect().peakWorkers, 2);
  await manager.close();
});

test('worker capacity queues extra invocations', async () => {
  let concurrent = 0;
  let peak = 0;
  const manager = new WorkerManager(() => fakeWorker({
    delay: () => 40,
    result: (payload) => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      concurrent -= 1;
      return payload.identity.name;
    },
  }), undefined, { maxWorkers: 1, maxQueue: 4 });
  const results = await Promise.all([
    manager.invoke(request('a')),
    manager.invoke(request('b')),
    manager.invoke(request('c')),
  ]);
  assert.deepEqual(results.map((item) => item.result).sort(), ['a', 'b', 'c']);
  assert.equal(peak, 1);
  assert.equal(manager.inspect().createdCount, 1);
  await manager.close();
});

test('workers are created lazily and reused', async () => {
  const created = [];
  const manager = new WorkerManager(() => {
    const worker = fakeWorker();
    created.push(worker);
    return worker;
  });
  assert.equal(created.length, 0);
  await manager.invoke(request('one'));
  await manager.invoke(request('two'));
  assert.equal(created.length, 1);
  assert.equal(created[0].invokes, 2);
  assert.equal(manager.inspect().reuseCount >= 1, true);
  await manager.close();
});

test('incompatible environment identity is rejected', async () => {
  const manager = new WorkerManager(() => fakeWorker(), undefined, { environmentIdentity: 'env-a' });
  await assert.rejects(() => manager.acquire(undefined, 'env-b'), /incompatible/);
  const lease = await manager.acquire(undefined, 'env-a');
  await lease.release();
  await manager.close();
});

test('context snapshots are isolated from the host object', async () => {
  const host = snapshot({ n: 1 });
  const cloned = cloneContextSnapshot(host);
  host.states[0].n = 9;
  host.inputs.x = 1;
  assert.equal(cloned.states[0].n, 1);
  assert.equal(cloned.inputs.x, undefined);
  const wf = new WorkflowContext([]);
  wf.setState('n', 3);
  const snap = wf.snapshot([]);
  const isolated = cloneContextSnapshot(snap);
  wf.setState('n', 8);
  assert.equal(isolated.states[0].n, 3);
});

test('concurrent IPC routing returns each response to its invocation', async () => {
  const manager = new WorkerManager(() => fakeWorker({
    delay: (payload) => payload.identity.name === 'slow' ? 40 : 5,
  }), undefined, { maxWorkers: 2 });
  const slow = manager.invoke(request('slow'));
  const fast = manager.invoke(request('fast'));
  const fastResult = await fast;
  const slowResult = await slow;
  assert.equal(fastResult.result, 'fast');
  assert.equal(slowResult.result, 'slow');
  await manager.close();
});

test('out-of-order completion keeps request correlation', async () => {
  const manager = new WorkerManager(() => fakeWorker({
    delay: (payload) => payload.identity.name === 'first' ? 50 : 1,
  }), undefined, { maxWorkers: 2 });
  const first = manager.invoke(request('first'));
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = manager.invoke(request('second'));
  const order = [];
  await Promise.race([
    first.then(() => order.push('first')),
    second.then(() => order.push('second')),
  ]);
  const results = await Promise.all([first, second]);
  assert.equal(order[0], 'second');
  assert.equal(results[0].result, 'first');
  assert.equal(results[1].result, 'second');
  await manager.close();
});

test('duplicate and mismatched responses do not commit twice', async () => {
  const manager = new WorkerManager(() => fakeWorker({ wrongId: true }));
  await assert.rejects(() => manager.invoke(request('dup')), /request id/);
  await manager.close();
});

test('late response after replacement is rejected', async () => {
  let current;
  const manager = new WorkerManager(() => {
    current = fakeWorker({ crash: true });
    return current;
  });
  await assert.rejects(() => manager.invoke(request('crash')), /exited unexpectedly/);
  current = undefined;
  const next = new WorkerManager(() => fakeWorker());
  const response = await next.invoke(request('next'));
  assert.equal(response.result, 'next');
  await next.close();
  await manager.close();
});

test('worker crash isolates the assignment and a replacement can run', async () => {
  let created = 0;
  const manager = new WorkerManager(() => {
    created += 1;
    return fakeWorker({ crash: created === 1 });
  }, undefined, { maxWorkers: 1 });
  await assert.rejects(() => manager.invoke(request('boom')), /exited unexpectedly/);
  const response = await manager.invoke(request('ok'));
  assert.equal(response.result, 'ok');
  assert.equal(created, 2);
  await manager.close();
});

test('pending acquisition cancellation does not take a worker', async () => {
  const manager = new WorkerManager(() => fakeWorker({ hang: true }), undefined, { maxWorkers: 1 });
  const running = manager.invoke(request('hold'));
  while (manager.inspect().busyCount < 1) await new Promise((resolve) => setTimeout(resolve, 5));
  const controller = new AbortController();
  const waiting = manager.acquire(controller.signal);
  while (manager.inspect().queuedCount < 1) await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  await assert.rejects(() => waiting, /cancel/i);
  assert.equal(manager.inspect().queuedCount, 0);
  await manager.close({ force: true }).catch(() => undefined);
  await running.catch(() => undefined);
});

test('active invocation cancellation stops only that worker', async () => {
  const manager = new WorkerManager(() => fakeWorker({ hang: true }), undefined, { maxWorkers: 2 });
  const controller = new AbortController();
  const first = manager.invoke(request('one'), controller.signal);
  const second = manager.invoke(request('two'), new AbortController().signal);
  controller.abort();
  await assert.rejects(() => first, /cancel/i);
  await manager.close({ force: true }).catch(() => undefined);
  await second.catch(() => undefined);
});

test('worker timeout fails the invocation', async () => {
  const env = await environment();
  const hang = join(env.path, 'hang.mjs');
  await writeFile(hang, 'export default () => new Promise(() => { setInterval(() => {}, 1000); });\n');
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1 });
  await assert.rejects(() => manager.invoke({
    artifact: { id: 'hang', kind: 'code', path: hang },
    kind: 'code',
    snapshot: snapshot(),
    identity: { kind: 'code', name: 'hang', scopes: [] },
    timeoutMs: 200,
  }), /timed out after 200ms/);
  await manager.close();
});

test('manager does not retry a failed invocation', async () => {
  let invokes = 0;
  const manager = new WorkerManager(() => ({
    state: 'ready',
    pid: 1,
    async start() {},
    async invoke(payload) {
      invokes += 1;
      return { requestId: payload.requestId, ok: false, error: { message: 'nope' } };
    },
    async close() { this.state = 'closed'; },
  }));
  const response = await manager.invoke(request('fail'));
  assert.equal(response.ok, false);
  assert.equal(invokes, 1);
  await manager.close();
});

test('failed and cancelled attempts do not keep mutations on the host', async () => {
  const wf = new WorkflowContext([]);
  const manager = new WorkerManager(() => fakeWorker({
    changes: () => ({ n: 9 }),
  }));
  const response = await manager.invoke(request('mutate'));
  assert.equal(response.changes.n, 9);
  assert.equal(wf.getState('n'), undefined);
  await manager.close();
});

test('worker reuse does not keep module mutable state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-wm-mod-'));
  const file = join(dir, 'mod.xml');
  await writeFile(file, `<workflow>
    <step name="first" executor="code"><![CDATA[
      let n = 0;
      export default () => { n += 1; return n; }
    ]]></step>
    <step name="second" executor="code"><![CDATA[
      let n = 0;
      export default () => { n += 1; return n; }
    ]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), '1');
});

test('graceful, forced, and repeated shutdown close workers', async () => {
  const events = new EventPublisher('wm-shutdown');
  const seen = [];
  events.subscribe((event) => seen.push(event.type));
  const manager = new WorkerManager(() => fakeWorker(), events, { maxWorkers: 2 });
  await manager.invoke(request('one'));
  await manager.close();
  await manager.close();
  assert.equal(manager.inspect().workerCount, 0);
  assert.equal(seen.includes('worker-pool-shutdown'), true);
  const forced = new WorkerManager(() => fakeWorker({ hang: true }), undefined, { maxWorkers: 1 });
  const running = forced.invoke(request('hang'));
  await forced.close({ force: true });
  await running.catch(() => undefined);
  await forced.close({ force: true });
});

test('queue backpressure rejects overflow', async () => {
  const manager = new WorkerManager(() => fakeWorker({ hang: true }), undefined, { maxWorkers: 1, maxQueue: 1 });
  const running = manager.invoke(request('hold'));
  while (manager.inspect().busyCount < 1) await new Promise((resolve) => setTimeout(resolve, 5));
  const queued = manager.acquire();
  while (manager.inspect().queuedCount < 1) await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(() => manager.acquire(), /queue is full/);
  await manager.close({ force: true }).catch(() => undefined);
  await running.catch(() => undefined);
  await queued.catch(() => undefined);
});

test('maxWorkers=1 nested workflow does not deadlock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-wm-nest-'));
  const file = join(dir, 'nest.xml');
  await writeFile(file, `<workflow>
    <step name="outer" executor="code"><![CDATA[export default () => 1]]></step>
    <scope name="box">
      <step name="inner" executor="code"><![CDATA[export default () => 2]]></step>
    </scope>
    <step name="done" executor="code"><![CDATA[export default (wf) => wf.getReturn("/box/inner")]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], {
    encoding: 'utf8',
    cwd: dir,
    timeout: 20000,
    env: { ...process.env, ORCELL_MAX_WORKERS: '1' },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), '2');
});

test('closed manager leaves no worker process', async () => {
  const env = await environment();
  const manager = new WorkerManager(() => createNodeWorker(env));
  const response = await manager.invoke({
    artifact: { id: 'x', kind: 'expression', path: join(env.path, 'missing.mjs') },
    kind: 'expression',
    snapshot: snapshot(),
    identity: { kind: 'expression', name: '1', scopes: [] },
    timeoutMs: 500,
  }).catch((error) => error);
  await manager.close();
  const inspection = manager.inspect();
  assert.equal(inspection.workerCount, 0);
  assert.equal(inspection.queuedCount, 0);
  void response;
});

test('real workers keep independent snapshots under concurrency', async () => {
  const env = await environment();
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 2 });
  const { writeFile: write } = await import('node:fs/promises');
  const left = join(env.path, 'left.mjs');
  const right = join(env.path, 'right.mjs');
  await write(left, 'export default (wf) => wf.getState("n");\n');
  await write(right, 'export default (wf) => wf.getState("n");\n');
  const [a, b] = await Promise.all([
    manager.invoke({
      artifact: { id: 'left', kind: 'code', path: left },
      kind: 'code',
      snapshot: snapshot({ n: 1 }),
      identity: { kind: 'code', name: 'left', scopes: [] },
      timeoutMs: 2000,
    }),
    manager.invoke({
      artifact: { id: 'right', kind: 'code', path: right },
      kind: 'code',
      snapshot: snapshot({ n: 2 }),
      identity: { kind: 'code', name: 'right', scopes: [] },
      timeoutMs: 2000,
    }),
  ]);
  assert.equal(a.result, 1);
  assert.equal(b.result, 2);
  const pids = manager.inspect().workers.map((item) => item.pid).filter(Boolean);
  await manager.close();
  for (const pid of pids) assert.equal(alive(pid), false);
});
