import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NodeArtifactBuilder } from '../dist/adapters/node/artifacts.js';
import { createNodeWorker } from '../dist/adapters/node/worker.js';
import { buildWorkflow } from '../dist/builder/builder.js';
import { CodeExecutor } from '../dist/executors/code.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkerManager } from '../dist/workers/manager.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { invokeStep } from '../dist/runtime/invoke.js';

const cli = resolve('dist/cli.js');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function events(dir) {
  const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
  const lines = [];
  for (const name of names) {
    const text = await readFile(join(dir, '.workflow', name), 'utf8');
    for (const line of text.trim().split('\n')) lines.push(JSON.parse(line));
  }
  return lines;
}

test('code cells and expressions in one run share a worker pid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-worker-share-'));
  const file = join(dir, 'share.xml');
  await writeFile(file, `<workflow>
    <step name="first" executor="code"><![CDATA[export default () => process.pid]]></step>
    <goto target="/second"><![CDATA[process.pid > 0]]></goto>
    <step name="second" executor="code"><![CDATA[export default (wf) => wf.getReturn("/first") === process.pid]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'true\n');
});

test('goto reuse keeps the same worker and different runs use different workers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-worker-runs-'));
  const file = join(dir, 'loop.xml');
  await writeFile(file, `<workflow>
    <step name="inc" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return process.pid; }]]></step>
    <goto target="/inc"><![CDATA[(wf.getState("n") ?? 0) < 3]]></goto>
  </workflow>`);
  const first = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  const second = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  const firstPid = Number(first.stdout.trim());
  const secondPid = Number(second.stdout.trim());
  assert.ok(firstPid > 0);
  assert.notEqual(firstPid, secondPid);
  const logs = await events(dir);
  const pids = logs.filter((event) => event.type === 'worker-ready').map((event) => event.payload.pid);
  assert.equal(pids.length, 2);
  assert.equal(new Set(pids).size, 2);
});

test('workflow context stays isolated across invocations in one run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-worker-ctx-'));
  const file = join(dir, 'ctx.xml');
  await writeFile(file, `<workflow>
    <step name="write" executor="code"><![CDATA[export default (wf) => { wf.setState("n", 4); return wf.getState("n"); }]]></step>
    <scope name="box">
      <step name="inner" executor="code"><![CDATA[export default (wf) => { wf.setState("n", 9); return [wf.getState("n"), wf.getState("../n")]; }]]></step>
    </scope>
    <step name="read" executor="code"><![CDATA[export default (wf) => [wf.getState("n"), wf.getReturn("/box/inner")]]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [4, [9, 4]]);
});

test('a pure LLM workflow does not start a Node worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-worker-llm-'));
  const file = join(dir, 'llm.xml');
  await writeFile(file, `<workflow>
    <step name="ask" executor="llm" config='{"model":"openai/gpt-4.1-mini"}'>hello</step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.notEqual(run.status, 0);
  const logs = await events(dir);
  assert.equal(logs.some((event) => event.type === 'worker-start' || event.type === 'worker-ready'), false);
});

test('stdout and stderr stay separate from the IPC result', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-worker-io-'));
  const file = join(dir, 'io.xml');
  await writeFile(file, `<workflow>
    <step name="talk" executor="code"><![CDATA[export default () => { console.log("out"); console.error("err"); return "ok"; }]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /out/);
  assert.match(run.stdout, /ok/);
  assert.match(run.stderr, /err/);
});

test('a finished or failed run leaves no worker process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-worker-clean-'));
  const ok = join(dir, 'ok.xml');
  const bad = join(dir, 'bad.xml');
  await writeFile(ok, `<workflow><step name="pid" executor="code"><![CDATA[export default () => process.pid]]></step></workflow>`);
  await writeFile(bad, `<workflow><step name="boom" executor="code"><![CDATA[export default () => { throw new Error("boom"); }]]></step></workflow>`);
  const success = spawnSync(process.execPath, [cli, 'exec', ok], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(success.status, 0, success.stderr);
  assert.equal(alive(Number(success.stdout.trim())), false);
  const failed = spawnSync(process.execPath, [cli, 'exec', bad], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.notEqual(failed.status, 0);
  const logs = await events(dir);
  for (const event of logs.filter((item) => item.type === 'worker-ready')) {
    assert.equal(alive(event.payload.pid), false);
  }
});

test('timeout kills the worker and a later invocation starts a new one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-worker-timeout-'));
  const environment = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
  const hang = {
    type: 'step',
    identity: { path: '/hang', scopes: [], name: 'hang', index: 0 },
    name: 'hang',
    executor: 'code',
    content: 'export default () => new Promise(() => { setInterval(() => {}, 1000); })',
    config: { executor: 'code' },
    timeout: 200,
    static: false,
  };
  const next = {
    type: 'step',
    identity: { path: '/next', scopes: [], name: 'next', index: 1 },
    name: 'next',
    executor: 'code',
    content: 'export default () => process.pid',
    config: { executor: 'code' },
    static: false,
  };
  const build = await buildWorkflow({
    environment: { lang: 'javascript' },
    root: {
      type: 'workflow',
      identity: { path: '/', scopes: [], index: 0 },
      mode: 'sequential',
      nodes: [hang, next],
    },
  }, environment, new NodeArtifactBuilder(environment), join(dir, '.workflow'));
  const workers = new WorkerManager(() => createNodeWorker(environment));
  const registry = new ExecutorRegistry();
  registry.register(new CodeExecutor(environment, build, workers));
  const runtime = new Runtime(new WorkflowContext([]), new EventPublisher('timeout-run'), registry, { evaluate: async () => undefined });
  await assert.rejects(() => runtime.invokeStep(hang), /timed out after 200ms/);
  const pid = await runtime.invokeStep(next);
  assert.equal(typeof pid, 'number');
  await workers.close();
  assert.equal(alive(pid), false);
});

test('a crashed worker fails the pending request and does not hang', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-worker-crash-'));
  const file = join(dir, 'crash.xml');
  await writeFile(file, `<workflow><step name="boom" executor="code"><![CDATA[export default () => process.exit(1)]]></step></workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 10000 });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /exited unexpectedly|Worker/);
});

test('worker manager does not retry a failed invocation', async () => {
  let invokes = 0;
  const manager = new WorkerManager(() => ({
    state: 'ready',
    pid: 1,
    async start() {},
    async invoke(request) {
      invokes += 1;
      return { requestId: request.requestId, ok: false, error: { message: 'nope' } };
    },
    async close() { this.state = 'closed'; },
  }));
  const response = await manager.invoke({
    artifact: { id: 'a', kind: 'code', path: '/tmp/a.mjs' },
    kind: 'code',
    snapshot: { scopes: [], states: [{}], returns: {}, args: [], inputs: {} },
    identity: { kind: 'code', name: 'a', scopes: [] },
    timeoutMs: 1000,
  });
  assert.equal(response.ok, false);
  assert.equal(invokes, 1);
  await manager.close();
});

test('request ids pair responses and ignore a delayed foreign response', async () => {
  const manager = new WorkerManager(() => ({
    state: 'ready',
    pid: 1,
    async start() {},
    async invoke(request) {
      return { requestId: 'other', ok: true, result: 1 };
    },
    async close() { this.state = 'closed'; },
  }));
  await assert.rejects(() => manager.invoke({
    artifact: { id: 'a', kind: 'code', path: '/tmp/a.mjs' },
    kind: 'code',
    snapshot: { scopes: [], states: [{}], returns: {}, args: [], inputs: {} },
    identity: { kind: 'code', name: 'a', scopes: [] },
    timeoutMs: 1000,
  }), /request id/);
  await manager.close();
});

test('a failed worker close does not start the next attempt', async () => {
  let starts = 0;
  let invokes = 0;
  const published = [];
  const events = new EventPublisher('close-fail');
  events.subscribe((event) => published.push(event));
  const manager = new WorkerManager(() => {
    starts += 1;
    return {
      state: 'created',
      pid: 42,
      async start() { this.state = 'ready'; },
      async invoke(_request, signal) {
        invokes += 1;
        this.state = 'busy';
        await new Promise((_, reject) => {
          const fail = () => reject(signal?.reason ?? new Error('aborted'));
          if (signal?.aborted) fail();
          else signal?.addEventListener('abort', fail, { once: true });
        });
      },
      async close() {
        this.state = 'failed';
        throw new Error('close failed');
      },
    };
  }, events);
  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'code',
    validate() {},
    async execute(step, context) {
      await manager.invoke({
        artifact: { id: 'a', kind: 'code', path: '/tmp/a.mjs' },
        kind: 'code',
        snapshot: context.wf.snapshot(context.scopes),
        identity: { kind: 'code', name: step.name, scopes: [...context.scopes] },
        timeoutMs: context.timeoutMs,
      }, context.signal);
      return { value: 'late', changes: { n: 9 } };
    },
  });
  const wf = new WorkflowContext([]);
  await assert.rejects(
    () => invokeStep({
      type: 'step',
      identity: { path: '/work', scopes: [], name: 'work', index: 0 },
      name: 'work',
      executor: 'code',
      content: 'unused',
      config: { executor: 'code' },
      static: false,
      retry: { retries: 2 },
      timeout: 50,
    }, { wf, events, registry }),
    /did not terminate/,
  );
  assert.equal(starts, 1);
  assert.equal(invokes, 1);
  assert.equal(wf.getState('n'), undefined);
  assert.equal(published.some((event) => event.type === 'worker-closed'), false);
  assert.equal(published.some((event) => event.type === 'retry'), false);
  await assert.rejects(() => manager.close(), /did not terminate|close failed/);
});

test('a failed invocation does not commit state through the worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-worker-commit-'));
  const environment = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
  const step = {
    type: 'step',
    identity: { path: '/bad', scopes: [], name: 'bad', index: 0 },
    name: 'bad',
    executor: 'code',
    content: 'export default (wf) => { wf.setState("n", 9); return 3; }',
    config: { executor: 'code' },
    output: { schema: { type: 'string' } },
    static: false,
  };
  const build = await buildWorkflow({
    environment: { lang: 'javascript' },
    root: {
      type: 'workflow',
      identity: { path: '/', scopes: [], index: 0 },
      mode: 'sequential',
      nodes: [step],
    },
  }, environment, new NodeArtifactBuilder(environment), join(dir, '.workflow'));
  const workers = new WorkerManager(() => createNodeWorker(environment));
  const registry = new ExecutorRegistry();
  registry.register(new CodeExecutor(environment, build, workers));
  const wf = new WorkflowContext([]);
  const runtime = new Runtime(wf, new EventPublisher('commit-run'), registry, { evaluate: async () => undefined });
  await assert.rejects(() => runtime.invokeStep(step), /does not match schema/);
  assert.equal(wf.getState('n'), undefined);
  await workers.close();
});
