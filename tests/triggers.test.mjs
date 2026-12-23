import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildWorkflowFile, executeBuiltProgram, runWorkflow, validateWorkflow } from '../dist/app.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { loadWorkflow } from '../dist/xml/workflow.js';
import { TriggerRegistry } from '../dist/triggers/registry.js';
import { createDefaultTriggerRegistry } from '../dist/triggers/defaults.js';
import { cliTrigger, controllableTrigger, finiteTrigger, immediateTrigger } from '../dist/triggers/providers.js';
import { cloneTriggerEvent } from '../dist/triggers/types.js';

const cli = resolve('dist/cli.js');

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-trigger-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
}

function invoke(args, cwd, timeout = 20000) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd, timeout });
}

function runtime(triggers) {
  return new Runtime(
    new WorkflowContext(['alpha']),
    new EventPublisher('trigger-run'),
    new ExecutorRegistry(),
    { evaluate: async () => undefined },
    undefined,
    undefined,
    undefined,
    triggers,
  );
}

test('workflow defaults to cli and scope defaults to immediate', async () => {
  const { file } = await writeWorkflow('defaults.xml', `<workflow>
    <scope name="box">
      <step name="n" executor="code">export default () => 1</step>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.equal(workflow.root.trigger, 'cli');
  assert.deepEqual(workflow.root.triggerConfig, {});
  assert.equal(workflow.root.nodes[0].trigger, 'immediate');
  assert.deepEqual(workflow.root.nodes[0].triggerConfig, {});
});

test('explicit trigger and trigger-config are preserved', async () => {
  const { file } = await writeWorkflow('explicit.xml', `<workflow trigger="mock" trigger-config='{"payload":{"ok":true}}'>
    <scope name="box" trigger="finite" trigger-config='{"events":[1,2]}'>
      <step name="n" executor="code">export default () => 1</step>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.equal(workflow.root.trigger, 'mock');
  assert.deepEqual(workflow.root.triggerConfig, { payload: { ok: true } });
  assert.equal(workflow.root.nodes[0].trigger, 'finite');
  assert.deepEqual(workflow.root.nodes[0].triggerConfig, { events: [1, 2] });
});

test('invalid trigger-config JSON, type, unknown provider, and provider fields fail validate', async () => {
  const cases = [
    [`<workflow trigger-config='{'><step name="n" executor="code">export default () => 1</step></workflow>`, /JSON/],
    [`<workflow trigger-config='[]'><step name="n" executor="code">export default () => 1</step></workflow>`, /JSON object/],
    [`<workflow trigger="http"><step name="n" executor="code">export default () => 1</step></workflow>`, /Unknown trigger provider/],
    [`<workflow trigger="cli" trigger-config='{"port":1}'><step name="n" executor="code">export default () => 1</step></workflow>`, /does not support config field/],
    [`<workflow trigger="finite" trigger-config='{}'><step name="n" executor="code">export default () => 1</step></workflow>`, /events must be an array/],
  ];
  for (const [xml, pattern] of cases) {
    const { dir, file } = await writeWorkflow('invalid.xml', xml);
    await assert.rejects(() => validateWorkflow(file), pattern);
    const run = invoke(['validate', file], dir);
    assert.notEqual(run.status, 0);
    assert.equal(run.stdout, '');
  }
});

test('registry rejects duplicate and unknown providers', () => {
  const registry = new TriggerRegistry();
  registry.register(cliTrigger);
  assert.throws(() => registry.register(cliTrigger), /already registered/);
  assert.throws(() => registry.resolve('missing'), /Unknown trigger provider/);
  const fresh = createDefaultTriggerRegistry();
  const other = createDefaultTriggerRegistry();
  fresh.register({
    type: 'once',
    continuous: false,
    validateConfig() {},
    async open() { return immediateTrigger.open({ config: {}, signal: new AbortController().signal, args: [], definitionPath: '/' }); },
  });
  assert.equal(other.has('once'), false);
});

test('finite source yields every event and then completes naturally', async () => {
  const signal = new AbortController().signal;
  const subscription = await finiteTrigger.open({
    config: { events: ['a', 'b'] },
    signal,
    args: [],
    definitionPath: '/',
  });
  assert.equal((await subscription.next()).payload, 'a');
  assert.equal((await subscription.next()).payload, 'b');
  assert.equal(await subscription.next(), undefined);
  await subscription.dispose();
  await subscription.dispose();
  await subscription.stop();
});

test('cli and immediate providers emit one serializable event', async () => {
  const signal = new AbortController().signal;
  const cliSub = await cliTrigger.open({ config: {}, signal, args: ['x'], definitionPath: '/' });
  const cliEvent = await cliSub.next();
  assert.equal(cliEvent.type, 'cli');
  assert.deepEqual(cliEvent.payload, { args: ['x'] });
  assert.equal((await cliSub.next()).type, 'cli');
  await cliSub.stop();
  assert.equal(await cliSub.next(), undefined);
  await cliSub.dispose();

  const immediate = await immediateTrigger.open({ config: {}, signal, args: [], definitionPath: '/box' });
  const event = await immediate.next();
  assert.equal(event.type, 'immediate');
  assert.deepEqual(event.payload, { path: '/box' });
  await immediate.dispose();
});

test('initialization failure, runtime failure, and cancellation while waiting', async () => {
  const registry = createDefaultTriggerRegistry();
  const session = runtime(registry);
  await session.openRoot();
  await assert.rejects(
    () => session.startContainerTrigger('/', { type: 'failing', config: { when: 'init' } }),
    /initialization/,
  );
  await session.finishContainers('failed');

  const nextFail = runtime(registry);
  await nextFail.openRoot();
  await assert.rejects(
    () => nextFail.startContainerTrigger('/', { type: 'failing', config: { when: 'next' } }),
    /waiting/,
  );
  await nextFail.finishContainers('failed');

  const controller = new AbortController();
  const waiting = new Runtime(
    new WorkflowContext([]),
    new EventPublisher('cancel-wait'),
    new ExecutorRegistry(),
    { evaluate: async () => undefined },
    controller.signal,
    undefined,
    undefined,
    registry,
  );
  await waiting.openRoot();
  const pending = waiting.startContainerTrigger('/', { type: 'controllable', config: {} });
  controller.abort();
  await assert.rejects(() => pending, /cancel/i);
  await waiting.finishContainers('cancelled');
});

test('trigger events stay isolated and cloned', async () => {
  const session = runtime();
  await session.openRoot();
  await session.startContainerTrigger('/', { type: 'cli', config: {} });
  const first = session.wf.trigger();
  first.payload.args.push('mutated');
  assert.deepEqual(session.wf.trigger().payload, { args: ['alpha'] });

  await session.enterContainer('/box');
  await session.startContainerTrigger('/box', { type: 'immediate', config: {} });
  assert.equal(session.wf.trigger().type, 'immediate');
  assert.equal(session.wf.trigger().payload.path, '/box');
  await session.completeContainer('/box');
  assert.equal(session.wf.trigger().type, 'cli');
  assert.deepEqual(session.wf.trigger().payload, { args: ['alpha'] });
  await session.finishContainers('succeeded');
  assert.equal(session.wf.trigger(), undefined);
});

test('generated programs expose trigger events and keep existing workflow results', async () => {
  const { dir, file } = await writeWorkflow('generated.xml', `<workflow trigger="mock" trigger-config='{"payload":{"n":4}}'>
    <scope name="box">
      <step name="inner" executor="code"><![CDATA[export default (wf) => wf.trigger().type + ":" + wf.trigger().payload.path]]></step>
    </scope>
    <step name="root" executor="code"><![CDATA[export default (wf) => wf.trigger().payload.n]]></step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  assert.equal(await executeBuiltProgram(product), 4);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '4\n');
  assert.equal(await runWorkflow(file), 4);

  const hello = invoke(['exec', resolve('examples/hello.xml')], dir);
  assert.equal(hello.status, 0, hello.stderr);
  assert.match(hello.stdout, /2/);
});

test('build does not start triggers and trigger settings change program identity', async () => {
  const waiting = await writeWorkflow('wait.xml', `<workflow trigger="controllable">
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  const started = Date.now();
  const built = invoke(['build', waiting.file], waiting.dir);
  assert.equal(built.status, 0, built.stderr);
  assert.ok(Date.now() - started < 5000);
  assert.equal(built.stdout.trim().endsWith('workflow.mjs'), true);

  const first = await writeWorkflow('id.xml', `<workflow trigger="cli">
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  const run1 = invoke(['exec', first.file], first.dir);
  assert.equal(run1.status, 0, run1.stderr);
  const a = await buildWorkflowFile(first.file);
  const envs = await readdir(join(first.dir, '.workflow', 'environments'));
  await writeFile(first.file, `<workflow trigger="mock" trigger-config='{"payload":1}'>
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  const run2 = invoke(['exec', first.file], first.dir);
  assert.equal(run2.status, 0, run2.stderr);
  const b = await buildWorkflowFile(first.file);
  assert.notEqual(a.programIdentity, b.programIdentity);
  assert.equal(a.environmentIdentity, b.environmentIdentity);
  assert.deepEqual(await readdir(join(first.dir, '.workflow', 'environments')), envs);
});

test('cloned trigger events reject functions and stay independent of provider data', () => {
  const event = {
    id: 'e1',
    type: 'mock',
    timestamp: '2026-01-01T00:00:00.000Z',
    payload: { n: 1 },
  };
  const cloned = cloneTriggerEvent(event);
  cloned.payload.n = 9;
  assert.equal(event.payload.n, 1);
  assert.throws(() => cloneTriggerEvent({ ...event, payload: () => 1 }), /serializable/);
});
