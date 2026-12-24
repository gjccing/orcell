import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createNodeWorker } from '../dist/adapters/node/worker.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { invokeStep } from '../dist/runtime/invoke.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { CodeExecutor } from '../dist/executors/code.js';
import { NodeArtifactBuilder } from '../dist/adapters/node/artifacts.js';
import { buildWorkflow } from '../dist/builder/builder.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { WorkerManager } from '../dist/workers/manager.js';
import { cloneContextSnapshot } from '../dist/workers/snapshot.js';
import { runWorkflow } from '../dist/app.js';

const cli = resolve('dist/cli.js');

function reserved() {
  return JSON.parse('{"__proto__":{"nested":true},"constructor":1,"prototype":2,"toString":3,"hasOwnProperty":4,"valueOf":5,"ok":6}');
}

function assertReserved(value) {
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.equal(Object.hasOwn(value, '__proto__'), true);
  assert.deepEqual(value.__proto__, { nested: true });
  assert.equal(value.constructor, 1);
  assert.equal(value.prototype, 2);
  assert.equal(value.toString, 3);
  assert.equal(value.hasOwnProperty, 4);
  assert.equal(value.valueOf, 5);
  assert.equal(value.ok, 6);
}

async function environment() {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-ser-'));
  const env = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
  return { dir, env };
}

function request(path, name, snapshot) {
  return {
    artifact: { id: name, kind: 'code', path },
    kind: 'code',
    snapshot,
    identity: { kind: 'code', name, scopes: [] },
    timeoutMs: 5000,
  };
}

test('snapshot clone preserves reserved keys and optional undefined fields', () => {
  const payload = reserved();
  const cloned = cloneContextSnapshot({
    scopes: [],
    states: [{ payload, missing: undefined }],
    returns: { step: [undefined, payload] },
    args: [],
    inputs: { payload },
    trigger: {
      id: 't1',
      type: 'cli',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload,
      metadata: payload,
    },
  });
  assertReserved(cloned.states[0].payload);
  assert.equal(Object.hasOwn(cloned.states[0], 'missing'), true);
  assert.equal(cloned.states[0].missing, undefined);
  assert.equal(cloned.returns.step[0], undefined);
  assertReserved(cloned.inputs.payload);
  assertReserved(cloned.trigger.payload);
  assertReserved(cloned.trigger.metadata);
  payload.ok = 99;
  assert.equal(cloned.inputs.payload.ok, 6);
});

test('real worker round trips reserved keys through input, state, trigger, result, and output', async () => {
  const { dir, env } = await environment();
  const artifact = join(dir, 'roundtrip.mjs');
  await writeFile(artifact, `export default (wf) => {
    const input = wf.input("payload");
    const state = wf.getState("payload");
    const trigger = wf.trigger();
    wf.setState("saved", input);
    return { input, state, trigger: trigger.payload, metadata: trigger.metadata };
  };\n`);
  const payload = reserved();
  const manager = new WorkerManager(() => createNodeWorker(env));
  const response = await manager.invoke(request(artifact, 'roundtrip', {
    scopes: [],
    states: [{ payload }],
    returns: {},
    args: [],
    inputs: { payload },
    trigger: {
      id: 't1',
      type: 'cli',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload,
      metadata: payload,
    },
  }));
  assert.equal(response.ok, true, response.error?.message);
  assertReserved(response.result.input);
  assertReserved(response.result.state);
  assertReserved(response.result.trigger);
  assertReserved(response.result.metadata);
  assertReserved(response.changes.saved);
  const read = response.operations.find((item) => item.method === 'getState');
  assertReserved(read.value);
  await manager.close();

  const file = join(dir, 'output.xml');
  await writeFile(file, `<workflow>
    <step name="make" executor="code"><![CDATA[export default () => JSON.parse('{"__proto__":123,"ok":1}')]]></step>
    <output>wf.getReturn("make")</output>
  </workflow>`);
  const output = await runWorkflow(file);
  assert.equal(Object.hasOwn(output, '__proto__'), true);
  assert.equal(output.__proto__, 123);
  assert.equal(output.ok, 1);
  assert.equal(Object.getPrototypeOf(output), Object.prototype);
});

test('expression results preserve reserved keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-ser-expr-'));
  const file = join(dir, 'expr.xml');
  await writeFile(file, `<workflow>
    <step name="seed" executor="code">export default () => 1</step>
    <output><![CDATA[JSON.parse('{"__proto__":7,"constructor":8,"ok":9}')]]></output>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.equal(Object.hasOwn(output, '__proto__'), true);
  assert.equal(output.__proto__, 7);
  assert.equal(output.constructor, 8);
  assert.equal(output.ok, 9);
});

test('invalid worker values fail without partial commit and leave the worker usable', async () => {
  const { dir, env } = await environment();
  const cases = {
    nestedFunction: 'export default (wf) => { wf.setState("n", 1); return { bad: () => 1 }; };',
    nonFinite: 'export default () => ({ bad: Infinity });',
    bigint: 'export default () => ({ bad: 1n });',
    circular: 'export default () => { const value = {}; value.self = value; return value; };',
    date: 'export default () => ({ bad: new Date() });',
    map: 'export default () => ({ bad: new Map() });',
    set: 'export default () => ({ bad: new Set() });',
    getter: 'export default () => { const value = {}; Object.defineProperty(value, "bad", { enumerable: true, get() { globalThis.got = true; return 1; } }); return value; };',
    toJSON: 'export default () => ({ bad: { toJSON() { globalThis.json = true; return 1; } } });',
    sparse: 'export default () => { const value = []; value[1] = 1; return value; };',
    extra: 'export default () => { const value = [1]; value.extra = 2; return value; };',
    symbol: 'export default () => { const value = { ok: 1 }; value[Symbol("hidden")] = 2; return value; };',
  };
  const ok = join(dir, 'ok.mjs');
  await writeFile(ok, 'export default () => ({ ok: true, previous: globalThis.got ?? false });\n');
  const manager = new WorkerManager(() => createNodeWorker(env));
  for (const [name, source] of Object.entries(cases)) {
    const path = join(dir, `${name}.mjs`);
    await writeFile(path, source);
    const failed = await manager.invoke(request(path, name, {
      scopes: [],
      states: [{}],
      returns: {},
      args: [],
      inputs: {},
    }));
    assert.equal(failed.ok, false, name);
    assert.match(failed.error.message, /Worker|contains|non-plain|sparse|extra|symbol|accessor|undefined|circular|function|bigint|non-finite/i);
  }
  const recovered = await manager.invoke(request(ok, 'ok', {
    scopes: [],
    states: [{}],
    returns: {},
    args: [],
    inputs: {},
  }));
  assert.equal(recovered.ok, true);
  assert.deepEqual(recovered.result, { ok: true, previous: false });
  await manager.close();
});

test('host rejects an invalid mutation before any state commit', async () => {
  const { dir, env } = await environment();
  const step = {
    type: 'step',
    identity: { path: '/bad', scopes: [], name: 'bad', index: 0 },
    name: 'bad',
    executor: 'code',
    content: 'export default (wf) => { wf.setState("good", 1); wf.setState("bad", () => 1); return 3; }',
    config: { executor: 'code' },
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
  }, env, new NodeArtifactBuilder(env), join(dir, '.workflow'));
  const workers = new WorkerManager(() => createNodeWorker(env));
  const registry = new ExecutorRegistry();
  registry.register(new CodeExecutor(env, build, workers));
  const wf = new WorkflowContext([]);
  await assert.rejects(() => invokeStep(step, {
    wf,
    events: new EventPublisher('ser-commit'),
    registry,
  }), /function|Worker|bad/);
  assert.equal(wf.getState('good'), undefined);
  assert.equal(wf.getState('bad'), undefined);
  await workers.close();
});

test('parallel merge and isolated export preserve reserved keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-ser-merge-'));
  const parallel = join(dir, 'parallel.xml');
  await writeFile(parallel, `<workflow>
    <scope name="tasks" mode="parallel">
      <step name="left" executor="code"><![CDATA[export default (wf) => { const value = JSON.parse('{"__proto__":1,"ok":2}'); wf.setState("left", value); return value; }]]></step>
      <step name="right" executor="code"><![CDATA[export default (wf) => { const value = JSON.parse('{"constructor":3,"ok":4}'); wf.setState("right", value); return value; }]]></step>
      <output>[wf.getState("left"), wf.getState("right")]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  const merged = await runWorkflow(parallel, [], { maxWorkers: 2 });
  assert.equal(Object.hasOwn(merged[0], '__proto__'), true);
  assert.equal(merged[0].__proto__, 1);
  assert.equal(merged[1].constructor, 3);

  const isolated = join(dir, 'isolated.xml');
  await writeFile(isolated, `<workflow>
    <scope name="box" isolated="true">
      <step name="make" executor="code"><![CDATA[export default () => JSON.parse('{"__proto__":5,"ok":6}')]]></step>
      <output>wf.getReturn("make")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const exported = await runWorkflow(isolated);
  assert.equal(Object.hasOwn(exported, '__proto__'), true);
  assert.equal(exported.__proto__, 5);
  assert.equal(exported.ok, 6);
});

test('strict JSON rejects nested undefined and runtime results preserve it', async () => {
  const { cloneJsonValue } = await import('../dist/json.js');
  assert.throws(() => cloneJsonValue({ bad: undefined }, 'strict'), /undefined/);
  const { dir, env } = await environment();
  const artifact = join(dir, 'undef.mjs');
  await writeFile(artifact, 'export default () => [undefined, { ok: undefined }];\n');
  const manager = new WorkerManager(() => createNodeWorker(env));
  try {
    const response = await manager.invoke(request(artifact, 'undef', {
      scopes: [],
      states: [{}],
      returns: {},
      args: [],
      inputs: {},
    }));
    assert.equal(response.ok, true, response.error?.message);
    assert.equal(response.result[0], undefined);
    assert.equal(Object.hasOwn(response.result[1], 'ok'), true);
    assert.equal(response.result[1].ok, undefined);
  } finally {
    await manager.close();
  }
});

test('legal undefined returns stay undefined', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-ser-undef-'));
  const file = join(dir, 'undef.xml');
  await writeFile(file, `<workflow>
    <step name="none" executor="code">export default () => undefined</step>
    <step name="read" executor="code">export default (wf) => wf.getReturn("none") ?? "missing"</step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'missing\n');
});
