import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { EventPublisher } from '../dist/events/publisher.js';
import { JsonlEventSink } from '../dist/events/jsonl.js';
import { RunStateProjector } from '../dist/events/projector.js';
import { parseEventLog, projectEvents, replayRunEvents } from '../dist/events/replay.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { invokeStep } from '../dist/runtime/invoke.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { CancelledError } from '../dist/runtime/errors.js';
import { WorkerManager } from '../dist/workers/manager.js';

const cli = resolve('dist/cli.js');

function collect(publisher) {
  const collected = [];
  publisher.subscribe((event) => { collected.push(event); });
  publisher.events = collected;
  return publisher;
}

async function logs(dir) {
  const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
  const events = [];
  for (const name of names) {
    const text = await readFile(join(dir, '.workflow', name), 'utf8');
    for (const line of text.trim().split('\n')) if (line) events.push(JSON.parse(line));
  }
  return events;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('different runs have different run ids and ordered sequences', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-events-run-'));
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow><step name="n" executor="code">export default () => 1</step></workflow>`);
  const first = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  const second = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log')).sort();
  assert.equal(names.length, 2);
  const firstEvents = parseEventLog(await readFile(join(dir, '.workflow', names[0]), 'utf8'));
  const secondEvents = parseEventLog(await readFile(join(dir, '.workflow', names[1]), 'utf8'));
  assert.notEqual(firstEvents[0].runId, secondEvents[0].runId);
  for (const events of [firstEvents, secondEvents]) {
    assert.equal(events[0].type, 'run-start');
    assert.equal(events.at(-1).type, 'run-end');
    events.forEach((event, index) => {
      assert.equal(event.sequence, index + 1);
      assert.equal(event.schemaVersion, '1');
      assert.equal(typeof event.timestamp, 'string');
    });
  }
});

test('nested scopes and goto visits keep distinct node and visit identities', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-events-visit-'));
  const file = join(dir, 'loop.xml');
  await writeFile(file, `<workflow>
    <step name="again" executor="code">export default () => 0</step>
    <scope name="box">
      <step name="inc" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    </scope>
    <goto target="/again"><![CDATA[(wf.getReturn("/box/inc") ?? 0) < 2]]></goto>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  const events = await logs(dir);
  const starts = events.filter((event) => event.type === 'cell-start' && event.payload.cell === 'inc');
  assert.equal(starts.length, 2);
  assert.equal(starts[0].nodeId, '/box/inc');
  assert.equal(starts[1].nodeId, '/box/inc');
  assert.notEqual(starts[0].visitId, starts[1].visitId);
  assert.equal(starts[0].payload.scope, '/box');
  const goto = events.find((event) => event.type === 'cell-start' && event.payload.kind === 'goto');
  assert.match(goto.nodeId, /#goto#/);
});

test('retry creates a new attempt and commits state once', async () => {
  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute(_step, context) {
      if (context.attempt === 1) throw new Error('again');
      return { value: 'ok', changes: { n: 4 } };
    },
  });
  const wf = new WorkflowContext([]);
  const events = collect(new EventPublisher('retry-run'));
  const projector = new RunStateProjector();
  events.addSink(projector);
  const runtime = new Runtime(wf, events, registry, { evaluate: async () => undefined });
  await runtime.runNode({
    kind: 'fake',
    identity: { path: '/work', scopes: [], name: 'work', index: 0 },
    scopes: [],
    name: 'work',
    cell: 'work',
  }, async () => {
    await runtime.invokeStep({
      type: 'step',
      identity: { path: '/work', scopes: [], name: 'work', index: 0 },
      name: 'work',
      executor: 'fake',
      content: 'unused',
      config: { executor: 'code' },
      static: false,
      retry: { retries: 1 },
    });
  });
  const attempts = events.events.filter((event) => event.type === 'attempt-start');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].visitId, attempts[1].visitId);
  assert.notEqual(attempts[0].attemptId, attempts[1].attemptId);
  assert.equal(events.events.filter((event) => event.type === 'state-committed').length, 1);
  assert.equal(wf.getState('n'), 4);
  const node = projector.nodeStatus('/work');
  assert.equal(node.visitCount, 1);
  assert.equal(node.visits[0].attempts.length, 2);
  assert.equal(node.visits[0].attempts[0].status, 'failed');
  assert.equal(node.status, 'succeeded');
});

test('worker output keeps the original request identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-events-out-'));
  const file = join(dir, 'out.xml');
  await writeFile(file, `<workflow>
    <step name="first" executor="code"><![CDATA[export default async () => { await new Promise((resolve) => setTimeout(() => { console.log("first"); resolve(); }, 80)); return 1; }]]></step>
    <step name="second" executor="code"><![CDATA[export default async () => { await new Promise((resolve) => setTimeout(resolve, 40)); console.log("second"); return 2; }]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /first/);
  assert.match(run.stdout, /second/);
  const events = await logs(dir);
  const first = events.find((event) => event.type === 'stdout' && event.payload.text.includes('first') && !event.payload.text.includes('second'));
  const second = events.find((event) => event.type === 'stdout' && event.payload.text.includes('second'));
  assert.equal(first.payload.cell, 'first');
  assert.equal(second.payload.cell, 'second');
  assert.ok(first.requestId);
  assert.ok(second.requestId);
  assert.notEqual(first.requestId, second.requestId);
});

test('timeout and crash publish worker failure events and clean up before recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-events-fail-'));
  const crashFile = join(dir, 'crash.xml');
  await writeFile(crashFile, `<workflow>
    <step name="boom" executor="code"><![CDATA[export default () => process.exit(1)]]></step>
  </workflow>`);
  const crashed = spawnSync(process.execPath, [cli, 'exec', crashFile], {
    encoding: 'utf8',
    cwd: dir,
    timeout: 20000,
  });
  assert.notEqual(crashed.status, 0);
  const crashEvents = await logs(dir);
  assert.equal(crashEvents.some((event) => event.type === 'worker-error'), true);
  assert.equal(crashEvents.some((event) => event.type === 'worker-closed'), true);
  assert.equal(crashEvents.at(-1).type, 'run-error');

  const recover = await mkdtemp(join(tmpdir(), 'orcell-events-recover-'));
  const { NodeArtifactBuilder } = await import('../dist/adapters/node/artifacts.js');
  const { buildWorkflow } = await import('../dist/builder/builder.js');
  const { EnvironmentManager } = await import('../dist/resources/manager.js');
  const { resolveResources } = await import('../dist/resources/resolver.js');
  const { createNodeWorker } = await import('../dist/adapters/node/worker.js');
  const { CodeExecutor } = await import('../dist/executors/code.js');
  const environment = await new EnvironmentManager(undefined, join(recover, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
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
  }, environment, new NodeArtifactBuilder(environment), join(recover, '.workflow'));
  const events = collect(new EventPublisher('recover-run'));
  const workers = new WorkerManager(() => createNodeWorker(environment), events);
  const registry = new ExecutorRegistry();
  registry.register(new CodeExecutor(environment, build, workers));
  const runtime = new Runtime(new WorkflowContext([]), events, registry, { evaluate: async () => undefined });
  await assert.rejects(() => runtime.invokeStep(hang), /timed out after 200ms/);
  assert.equal(events.events.some((event) => event.type === 'worker-error'), true);
  assert.equal(events.events.some((event) => event.type === 'worker-closed'), true);
  const failedPid = events.events.find((event) => event.type === 'worker-ready')?.payload.pid;
  assert.equal(alive(failedPid), false);
  assert.equal(events.events.some((event) => event.type === 'worker-closed'), true);
  const pid = await runtime.invokeStep(next);
  assert.equal(typeof pid, 'number');
  assert.notEqual(pid, failedPid);
  await workers.close();
});

test('run cancellation stops later cells and does not retry or commit', async () => {
  const calls = [];
  const registry = new ExecutorRegistry();
  const controller = new AbortController();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute(_step, context) {
      calls.push(context.attempt);
      controller.abort();
      return { value: 'late', changes: { n: 9 } };
    },
  });
  const wf = new WorkflowContext([]);
  const events = collect(new EventPublisher('cancel-run'));
  await assert.rejects(
    () => invokeStep({
      type: 'step',
      identity: { path: '/work', scopes: [], name: 'work', index: 0 },
      name: 'work',
      executor: 'fake',
      content: 'unused',
      config: { executor: 'code' },
      static: false,
      retry: { retries: 2 },
    }, { wf, events, registry, signal: controller.signal }),
    (error) => error instanceof CancelledError,
  );
  assert.deepEqual(calls, [1]);
  assert.equal(wf.getState('n'), undefined);
  assert.equal(events.events.some((event) => event.type === 'retry'), false);
  assert.equal(events.events.some((event) => event.type === 'state-committed'), false);
  assert.equal(events.events.find((event) => event.type === 'attempt-end').payload.status, 'cancelled');
});

test('success, failure, and cancellation each write one terminal event', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-events-term-'));
  const ok = join(dir, 'ok.xml');
  const bad = join(dir, 'bad.xml');
  const hang = join(dir, 'hang.xml');
  await writeFile(ok, `<workflow><step name="n" executor="code">export default () => 1</step></workflow>`);
  await writeFile(bad, `<workflow><step name="n" executor="code">export default () => { throw new Error("boom"); }</step></workflow>`);
  await writeFile(hang, `<workflow><step name="hang" executor="code"><![CDATA[export default () => new Promise(() => { setInterval(() => {}, 1000); })]]></step><step name="next" executor="code"><![CDATA[export default () => { process.getBuiltinModule("fs").writeFileSync("next-ran", "1"); return 2; }]]></step></workflow>`);
  assert.equal(spawnSync(process.execPath, [cli, 'exec', ok], { encoding: 'utf8', cwd: dir, timeout: 20000 }).status, 0);
  assert.notEqual(spawnSync(process.execPath, [cli, 'exec', bad], { encoding: 'utf8', cwd: dir, timeout: 20000 }).status, 0);
  const child = spawn(process.execPath, [cli, 'exec', hang], { cwd: dir, stdio: 'ignore' });
  const started = Date.now();
  while (Date.now() - started < 15000) {
    const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
    let running = false;
    for (const name of names) {
      const text = await readFile(join(dir, '.workflow', name), 'utf8');
      if (text.includes('"cell":"hang"') && text.includes('"type":"cell-start"')) running = true;
    }
    if (running) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill('SIGINT');
  await new Promise((resolve) => child.on('close', resolve));
  const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
  const terminals = [];
  for (const name of names) {
    const events = parseEventLog(await readFile(join(dir, '.workflow', name), 'utf8'));
    const ends = events.filter((event) => event.type === 'run-end' || event.type === 'run-error' || event.type === 'run-cancelled');
    assert.equal(ends.length, 1);
    terminals.push(ends[0].type);
    assert.equal(events.at(-1).type, ends[0].type);
  }
  assert.equal(terminals.includes('run-end'), true);
  assert.equal(terminals.includes('run-error'), true);
  assert.equal(terminals.includes('run-cancelled'), true);
  await assert.rejects(() => readFile(join(dir, 'next-ran'), 'utf8'));
});

test('event sink failure does not re-execute a cell', async () => {
  let calls = 0;
  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute() {
      calls += 1;
      return { value: 'ok' };
    },
  });
  const events = new EventPublisher('sink-run');
  events.addSink({
    async write() { throw new Error('sink failed'); },
    async flush() {},
  });
  const runtime = new Runtime(new WorkflowContext([]), events, registry, { evaluate: async () => undefined });
  assert.equal(await runtime.invokeStep({
    type: 'step',
    identity: { path: '/work', scopes: [], name: 'work', index: 0 },
    name: 'work',
    executor: 'fake',
    content: 'unused',
    config: { executor: 'code' },
    static: false,
  }), 'ok');
  assert.equal(calls, 1);
});

test('live projection matches replay and incomplete logs stay unknown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-events-replay-'));
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow><step name="n" executor="code">export default () => 1</step></workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
  const path = join(dir, '.workflow', names[0]);
  const text = await readFile(path, 'utf8');
  const replayed = await replayRunEvents(path);
  const live = projectEvents(parseEventLog(text));
  assert.deepEqual(replayed, live);
  assert.equal(replayed.status, 'succeeded');
  const incomplete = parseEventLog(`${text}{"schemaVersion":"1"`);
  assert.equal(incomplete.length, parseEventLog(text).length);
  const open = projectEvents(parseEventLog(text).filter((event) => event.type !== 'run-end'));
  assert.equal(open.status, 'running');
  const generated = (await readdir(join(dir, '.workflow', 'programs'), { recursive: true }))
    .map((name) => join(dir, '.workflow', 'programs', String(name)))
    .find((name) => name.endsWith('workflow.mjs'));
  assert.ok(generated);
  const direct = spawnSync(process.execPath, [generated], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, '1\n');
});

test('jsonl sink flushes accepted events and subscribers can unsubscribe', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-events-sub-'));
  const path = join(dir, 'run.log');
  const publisher = new EventPublisher('sub-run');
  const sink = new JsonlEventSink(path);
  const projector = new RunStateProjector();
  publisher.addSink(sink);
  publisher.addSink(projector);
  const seen = [];
  const stop = publisher.subscribe((event) => { seen.push(event.type); });
  await publisher.publish({ type: 'run-start', payload: { workflow: 'x', cells: 1, environment: { lang: 'javascript', version: null, runtime: 'node@22.0.0', hash: 'h' } } });
  stop();
  await publisher.publish({ type: 'run-end', payload: { status: 'succeeded', result: 1 } });
  await publisher.close();
  assert.deepEqual(seen, ['run-start']);
  const replayed = await replayRunEvents(path);
  assert.equal(replayed.status, 'succeeded');
  assert.equal(projector.snapshot().status, 'succeeded');
});

test('run start lists every node as not-run and later visits do not inherit earlier errors', async () => {
  const projector = new RunStateProjector();
  projector.apply({
    schemaVersion: '1',
    runId: 'seed-run',
    type: 'run-start',
    sequence: 1,
    timestamp: '2026-01-01T00:00:00.000Z',
    payload: {
      workflow: 'x',
      cells: 2,
      environment: { lang: 'javascript', version: null, runtime: 'node@22.0.0', hash: 'h' },
      nodes: [
        { nodeId: '/work', kind: 'code', scope: '/', name: 'work', cell: 'work' },
        { nodeId: '/later', kind: 'code', scope: '/', name: 'later', cell: 'later' },
      ],
    },
  });
  assert.equal(projector.nodeStatus('/work').status, 'not-run');
  assert.equal(projector.nodeStatus('/later').status, 'not-run');
  assert.equal(projector.snapshot().nodes.length, 2);

  projector.apply({
    schemaVersion: '1', runId: 'seed-run', type: 'cell-start', sequence: 2,
    timestamp: '2026-01-01T00:00:01.000Z', nodeId: '/work', visitId: 'visit-1',
    payload: { kind: 'code', scope: '/', name: 'work', cell: 'work' },
  });
  projector.apply({
    schemaVersion: '1', runId: 'seed-run', type: 'attempt-start', sequence: 3,
    timestamp: '2026-01-01T00:00:01.100Z', nodeId: '/work', visitId: 'visit-1', attemptId: 'attempt-1',
    payload: { cell: 'work', attempt: 1 },
  });
  projector.apply({
    schemaVersion: '1', runId: 'seed-run', type: 'attempt-end', sequence: 4,
    timestamp: '2026-01-01T00:00:01.200Z', nodeId: '/work', visitId: 'visit-1', attemptId: 'attempt-1',
    payload: { cell: 'work', attempt: 1, status: 'failed', message: 'first failed' },
  });
  projector.apply({
    schemaVersion: '1', runId: 'seed-run', type: 'cell-end', sequence: 5,
    timestamp: '2026-01-01T00:00:01.300Z', nodeId: '/work', visitId: 'visit-1',
    payload: { kind: 'code', scope: '/', name: 'work', cell: 'work', status: 'failed', duration: 300, message: 'first failed' },
  });
  projector.apply({
    schemaVersion: '1', runId: 'seed-run', type: 'cell-start', sequence: 6,
    timestamp: '2026-01-01T00:00:02.000Z', nodeId: '/work', visitId: 'visit-2',
    payload: { kind: 'code', scope: '/', name: 'work', cell: 'work' },
  });
  const current = projector.nodeStatus('/work');
  assert.equal(current.visitCount, 2);
  assert.equal(current.status, 'running');
  assert.equal(current.latestError, undefined);
  assert.equal(current.currentAttempt, undefined);
  assert.equal(current.visits[0].error, 'first failed');
  assert.equal(current.visits[1].visitId, 'visit-2');
  assert.equal(current.visits[1].error, undefined);

  projector.apply({
    schemaVersion: '1', runId: 'seed-run', type: 'cell-end', sequence: 7,
    timestamp: '2026-01-01T00:00:02.100Z', nodeId: '/work', visitId: 'visit-1',
    payload: { kind: 'code', scope: '/', name: 'work', cell: 'work', status: 'failed', duration: 1, message: 'late first visit' },
  });
  assert.equal(projector.nodeStatus('/work').status, 'running');
  assert.equal(projector.nodeStatus('/work').visits[0].error, 'late first visit');
  assert.equal(projector.nodeStatus('/work').visits[1].status, 'running');
});

test('published events are frozen and sink close failure does not throw', async () => {
  const publisher = new EventPublisher('freeze-run');
  publisher.addSink({
    async write() {},
    async flush() {},
    async close() { throw new Error('close failed'); },
  });
  const event = await publisher.publish({
    type: 'run-start',
    payload: { workflow: 'x', cells: 1, environment: { lang: 'javascript', version: null, runtime: 'node@22.0.0', hash: 'h' } },
  });
  assert.equal(Object.isFrozen(event), true);
  assert.equal(Object.isFrozen(event.payload), true);
  assert.throws(() => { event.payload.workflow = 'changed'; });
  await publisher.close();
});

test('event snapshots leave original nested runtime data mutable', async () => {
  const publisher = new EventPublisher('snapshot-run');
  const value = { nested: { n: 1 } };
  const changes = { box: { n: 1 } };
  const returned = await publisher.publish({
    type: 'return',
    payload: { cell: 'work', scope: '/', value },
  });
  const committed = await publisher.publish({
    type: 'state-committed',
    payload: { cell: 'work', scope: '/', changes },
  });
  value.nested.n = 2;
  changes.box.n = 3;
  assert.equal(Object.isFrozen(value), false);
  assert.equal(Object.isFrozen(value.nested), false);
  assert.equal(Object.isFrozen(changes.box), false);
  assert.equal(value.nested.n, 2);
  assert.equal(changes.box.n, 3);
  assert.equal(returned.payload.value.nested.n, 1);
  assert.equal(committed.payload.changes.box.n, 1);
  assert.equal(Object.isFrozen(returned.payload.value), true);
  assert.equal(Object.isFrozen(returned.payload.value.nested), true);
  assert.throws(() => { returned.payload.value.nested.n = 9; });
  await publisher.close();
});

test('event snapshot failure does not change a successful invocation', async () => {
  const registry = new ExecutorRegistry();
  const value = { nested: { n: 1 }, skip: () => 1 };
  registry.register({
    kind: 'fake',
    validate() {},
    async execute() {
      return { value, changes: { kept: { n: 1 } } };
    },
  });
  const wf = new WorkflowContext([]);
  const events = new EventPublisher('cycle-run');
  const runtime = new Runtime(wf, events, registry, { evaluate: async () => undefined });
  const result = await runtime.invokeStep({
    type: 'step',
    identity: { path: '/work', scopes: [], name: 'work', index: 0 },
    name: 'work',
    executor: 'fake',
    content: 'unused',
    config: { executor: 'code' },
    static: false,
  });
  assert.equal(result, value);
  result.nested.n = 4;
  wf.getState('kept').n = 5;
  assert.equal(wf.getReturn('/work').nested.n, 4);
  assert.equal(wf.getState('kept').n, 5);
  await events.close();
});

test('workflow return objects stay mutable after execution events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-events-mutate-'));
  const file = join(dir, 'mutate.xml');
  await writeFile(file, `<workflow>
    <step name="make" executor="code"><![CDATA[export default () => ({ nested: { n: 1 } })]]></step>
    <step name="edit" executor="code"><![CDATA[export default (wf) => { const value = wf.getReturn("/make"); value.nested.n = 2; return value.nested.n; }]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '2\n');
});

test('generated programs embed program identity and node metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-events-id-'));
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <step name="later" executor="code">export default () => 2</step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  const events = await logs(dir);
  const start = events.find((event) => event.type === 'run-start');
  assert.equal(typeof start.programIdentity, 'string');
  assert.equal(start.programIdentity.length > 0, true);
  assert.equal(start.payload.programIdentity, start.programIdentity);
  assert.equal(start.payload.nodes.some((node) => node.nodeId === '/n'), true);
  assert.equal(start.payload.nodes.some((node) => node.nodeId === '/later'), true);
  const generated = (await readdir(join(dir, '.workflow', 'programs'), { recursive: true }))
    .map((name) => join(dir, '.workflow', 'programs', String(name)))
    .find((name) => name.endsWith('workflow.mjs'));
  const source = await readFile(generated, 'utf8');
  assert.match(source, new RegExp(start.programIdentity));
});
