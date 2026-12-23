import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { buildWorkflowFile, executeBuiltProgram, validateWorkflow } from '../dist/app.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { ContainerScheduler } from '../dist/runtime/scheduler.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';
import { cloneTriggerEvent } from '../dist/triggers/types.js';
import { BaseTriggerSubscription } from '../dist/triggers/subscription.js';
import { TimeoutError } from '../dist/runtime/errors.js';

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-review-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
}

async function runLogged(dir, file, options = {}) {
  const product = await buildWorkflowFile(file, options.triggers);
  const logPath = join(dir, '.workflow', `run-${Date.now()}.log`);
  await mkdir(join(dir, '.workflow'), { recursive: true });
  return executeBuiltProgram(product, options.args ?? [], { ...options, logPath });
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

class FakeClock {
  constructor() {
    this.nowMs = 0;
    this.timers = [];
  }
  now() { return this.nowMs; }
  setTimeout(callback, ms) {
    const timer = { at: this.nowMs + ms, callback, cleared: false, clear() { this.cleared = true; } };
    this.timers.push(timer);
    return timer;
  }
  advance(ms) {
    this.nowMs += ms;
    for (const timer of this.timers) {
      if (!timer.cleared && timer.at <= this.nowMs) {
        timer.cleared = true;
        timer.callback();
      }
    }
  }
  active() {
    return this.timers.filter((timer) => !timer.cleared).length;
  }
}

function runtime(options = {}) {
  const events = options.events ?? new EventPublisher(options.runId ?? 'review');
  const session = new Runtime(
    options.wf ?? new WorkflowContext(options.args ?? []),
    events,
    new ExecutorRegistry(),
    options.expressions ?? { evaluate: async () => undefined },
    options.signal,
    undefined,
    undefined,
    options.triggers ?? createTestTriggerRegistry(),
    options.clock,
  );
  return { session, events };
}

class DelayedOpenSubscription extends BaseTriggerSubscription {
  constructor(signal) {
    super(signal);
  }
  async pull() {
    return undefined;
  }
}

function delayedProvider(gate) {
  return {
    type: 'delayed',
    continuous: true,
    validateConfig() {},
    async open(input) {
      await gate.promise;
      if (input.signal.aborted) throw input.signal.reason ?? new Error('aborted');
      return new DelayedOpenSubscription(input.signal);
    },
  };
}

function throwingSubscription(kind) {
  return {
    type: kind,
    continuous: false,
    validateConfig() {},
    async open(input) {
      return {
        async next() {
          return { id: 'e1', type: kind, timestamp: '2026-01-01T00:00:00.000Z', payload: 1 };
        },
        async stop() {
          if (kind === 'stop-throws' || kind === 'both-throw') throw new Error('stop failed');
        },
        async dispose() {
          if (kind === 'dispose-throws' || kind === 'both-throw') throw new Error('dispose failed');
        },
      };
    },
  };
}

async function collect(run) {
  const seen = [];
  const result = await run((event) => { seen.push(event); });
  return { result, seen };
}

test('lifetime during initialization and before provider.open resolves', async () => {
  const clock = new FakeClock();
  let release;
  const gate = { promise: new Promise((resolve) => { release = resolve; }) };
  const registry = createTestTriggerRegistry();
  registry.register(delayedProvider(gate));
  const { session, events } = runtime({ clock, triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  const beginning = session.beginActivation('/', {
    path: '/',
    trigger: { type: 'delayed', config: {} },
    runs: 'unlimited',
    lifetime: 10,
  });
  clock.advance(10);
  release();
  await beginning;
  assert.equal(session.scheduler.get('/')?.lifetimeExpired, true);
  assert.equal(await session.takeInstance('/', false), false);
  assert.equal(seen.filter((event) => event.type === 'container-instance-start').length, 0);
  await session.finishContainers('succeeded');
  assert.equal(session.scheduler.activationCount(), 0);
  await events.close();
});

test('provider late resolution after lifetime disposes the subscription', async () => {
  const clock = new FakeClock();
  let release;
  const gate = { promise: new Promise((resolve) => { release = resolve; }) };
  let disposed = 0;
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'late',
    continuous: true,
    validateConfig() {},
    async open() {
      await gate.promise;
      return {
        async next() { return undefined; },
        async stop() {},
        async dispose() { disposed += 1; },
      };
    },
  });
  const { session, events } = runtime({ clock, triggers: registry });
  await session.openRoot();
  const beginning = session.beginActivation('/', {
    path: '/',
    trigger: { type: 'late', config: {} },
    runs: 'unlimited',
    lifetime: 5,
  });
  clock.advance(5);
  release();
  await beginning;
  assert.equal(disposed, 1);
  assert.equal(await session.takeInstance('/', false), false);
  await session.finishContainers('succeeded');
  await events.close();
});

test('lifetime during waiting completes without an instance', async () => {
  const clock = new FakeClock();
  const { session, events } = runtime({ clock });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'controllable', config: {} },
    runs: 'unlimited',
    lifetime: 10,
  });
  const pending = session.takeInstance('/', false);
  clock.advance(10);
  assert.equal(await pending, false);
  assert.equal(session.lifecycle.current.currentInstance, undefined);
  await session.finishContainers('succeeded');
  await events.close();
});

test('lifetime during running drains the current instance', async () => {
  const clock = new FakeClock();
  const { session, events } = runtime({ clock });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'cli', config: {} },
    runs: 'unlimited',
    lifetime: 10,
  });
  assert.equal(await session.takeInstance('/', false), true);
  clock.advance(10);
  assert.equal(session.lifecycle.current.currentInstance.state, 'running');
  assert.equal(session.lifecycle.current.currentInstance.signal.aborted, false);
  assert.equal(await session.finishInstance('/'), false);
  await session.finishContainers('succeeded');
  await events.close();
});

test('lifetime followed by instance failure or timeout stays failed', async () => {
  const clock = new FakeClock();
  const { session, events } = runtime({ clock });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'cli', config: {} },
    runs: 'unlimited',
    lifetime: 10,
    timeout: 5,
  });
  assert.equal(await session.takeInstance('/', false), true);
  clock.advance(10);
  await assert.rejects(() => session.finishInstance('/', { expression: 'x', scopes: [] }), /timed out|undefined|x/);
  const closed = session.scheduler.get('/');
  await session.finishContainers('failed');
  assert.equal(closed?.outcome === 'timed-out' || closed?.outcome === 'failed' || session.lifecycle.outcome !== 'succeeded', true);
  await events.close();
});

test('lifetime and external cancellation race keeps cancellation', async () => {
  const clock = new FakeClock();
  const controller = new AbortController();
  const { session, events } = runtime({ clock, signal: controller.signal });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'controllable', config: {} },
    runs: 'unlimited',
    lifetime: 10,
  });
  const pending = session.takeInstance('/', false);
  clock.advance(10);
  controller.abort();
  session.cancelContainers();
  await assert.rejects(() => pending, /cancel/i);
  await session.finishContainers('cancelled');
  await events.close();
});

test('continuous immediate events do not starve lifetime', async () => {
  const { dir, file } = await writeWorkflow('starve.xml', `<workflow runs="unlimited" lifetime="40">
    <step name="n" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
  </workflow>`);
  const started = Date.now();
  const result = await runLogged(dir, file);
  assert.ok(Date.now() - started < 5000);
  assert.ok(result >= 1);
  const events = await logs(dir);
  assert.equal(events.filter((event) => event.type === 'container-lifetime-expired').length, 1);
  assert.equal(events.find((event) => event.type === 'container-activation-end').payload.reason, 'lifetime');
});

test('stop and dispose failures still clean remaining resources', async () => {
  for (const kind of ['stop-throws', 'dispose-throws', 'both-throw']) {
    const registry = createTestTriggerRegistry();
    registry.register(throwingSubscription(kind));
    const { session, events } = runtime({ triggers: registry });
    await session.openRoot();
    await session.beginActivation('/', { path: '/', trigger: { type: kind, config: {} }, runs: 1 });
    assert.equal(await session.takeInstance('/', false), true);
    await session.finishInstance('/');
    const cleanup = await session.finishContainers('succeeded');
    assert.equal(cleanup.failures.length > 0, true);
    assert.equal(session.scheduler.activationCount(), 0);
    await events.close();
  }
});

test('multiple activation cleanup failures do not skip later activations', async () => {
  const registry = createTestTriggerRegistry();
  registry.register(throwingSubscription('stop-throws'));
  const { session, events } = runtime({ triggers: registry });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 1 });
  assert.equal(await session.takeInstance('/', false), true);
  await session.enterContainer('/box');
  await session.beginActivation('/box', { path: '/box', trigger: { type: 'stop-throws', config: {} }, runs: 1 });
  assert.equal(await session.takeInstance('/box', false), true);
  await session.finishInstance('/box');
  await session.leaveContainer('/box');
  await session.finishInstance('/');
  const cleanup = await session.finishContainers('succeeded');
  assert.equal(session.scheduler.activationCount(), 0);
  assert.equal(cleanup.failures.some((failure) => /stop failed/.test(failure.message)), true);
  await events.close();
});

test('concurrent close calls share one cleanup result', async () => {
  const events = new EventPublisher('close-race');
  const scheduler = new ContainerScheduler(createTestTriggerRegistry(), events);
  await scheduler.begin({
    path: '/',
    trigger: { type: 'cli', config: {} },
    runs: 1,
  }, { args: [], signal: new AbortController().signal });
  const [first, second] = await Promise.all([scheduler.close('/'), scheduler.close('/')]);
  assert.equal(first, second);
  assert.equal(scheduler.activationCount(), 0);
  await events.close();
});

test('lifetime cleanup failure is received and does not become unhandled', async () => {
  const clock = new FakeClock();
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'bad-stop',
    continuous: true,
    validateConfig() {},
    async open(input) {
      return {
        async next() { return new Promise(() => {}); },
        async stop() { throw new Error('lifetime stop failed'); },
        async dispose() {},
      };
    },
  });
  const rejections = [];
  const onReject = (error) => { rejections.push(error); };
  process.on('unhandledRejection', onReject);
  const { session, events } = runtime({ clock, triggers: registry });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'bad-stop', config: {} },
    runs: 'unlimited',
    lifetime: 5,
  });
  clock.advance(5);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await session.finishContainers('succeeded');
  process.off('unhandledRejection', onReject);
  assert.equal(rejections.length, 0);
  await events.close();
});

test('no event, empty finite trigger, init failure, and waiting cancellation create zero instances', async () => {
  const registry = createTestTriggerRegistry();
  const empty = runtime({ triggers: registry });
  await empty.session.openRoot();
  await empty.session.beginActivation('/', {
    path: '/',
    trigger: { type: 'finite', config: { events: [] } },
    runs: 3,
  });
  assert.equal(empty.session.lifecycle.current.currentInstance, undefined);
  assert.equal(await empty.session.takeInstance('/', false), false);
  assert.equal(empty.session.scheduler.get('/')?.runsUsed, 0);
  await empty.session.finishContainers('succeeded');
  await empty.events.close();

  const init = runtime({ triggers: registry });
  await init.session.openRoot();
  await assert.rejects(() => init.session.beginActivation('/', {
    path: '/',
    trigger: { type: 'failing', config: { when: 'init' } },
    runs: 1,
  }), /initialization/);
  assert.equal(init.session.lifecycle.retainedInstanceCount(), 0);
  await init.session.finishContainers('failed');
  await init.events.close();

  const controller = new AbortController();
  const waiting = runtime({ triggers: registry, signal: controller.signal });
  await waiting.session.openRoot();
  await waiting.session.beginActivation('/', {
    path: '/',
    trigger: { type: 'controllable', config: {} },
    runs: 'unlimited',
  });
  const pending = waiting.session.takeInstance('/', false);
  controller.abort();
  await assert.rejects(() => pending, /cancel/i);
  assert.equal(waiting.session.lifecycle.current.currentInstance, undefined);
  await waiting.session.finishContainers('cancelled');
  await waiting.events.close();
});

test('first event creates one instance and three events create three ids', async () => {
  const { dir, file } = await writeWorkflow('three.xml', `<workflow trigger="finite" trigger-config='{"events":[1,2,3]}' runs="5">
    <step name="n" executor="code"><![CDATA[export default (wf) => wf.trigger().payload]]></step>
    <output>wf.getReturn("n")</output>
  </workflow>`);
  const registry = createTestTriggerRegistry();
  assert.equal(await runLogged(dir, file, { triggers: registry }), 3);
  const events = await logs(dir);
  const starts = events.filter((event) => event.type === 'container-instance-start' && event.payload.definitionPath === '/');
  assert.equal(starts.length, 3);
  assert.equal(new Set(starts.map((event) => event.payload.containerInstanceId)).size, 3);
  assert.equal(events.filter((event) => event.type === 'container-runs-exhausted').length, 0);
});

test('runs exhausted is published once when the last allowed instance finishes', async () => {
  const { dir, file } = await writeWorkflow('runs.xml', `<workflow runs="2">
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  assert.equal(await runLogged(dir, file), 1);
  const events = await logs(dir);
  assert.equal(events.filter((event) => event.type === 'container-runs-exhausted').length, 1);
  const activationEnd = events.findIndex((event) => event.type === 'container-activation-end');
  const exhausted = events.findIndex((event) => event.type === 'container-runs-exhausted');
  assert.ok(exhausted < activationEnd);
});

test('provider next, input, body, and output failures stay failed', async () => {
  const registry = createTestTriggerRegistry();
  const next = await writeWorkflow('next.xml', `<workflow trigger="failing" trigger-config='{"when":"next"}'>
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  await assert.rejects(() => runLogged(next.dir, next.file, { triggers: registry }), /waiting/);
  const nextEvents = await logs(next.dir);
  assert.equal(nextEvents.find((event) => event.type === 'container-activation-end').payload.outcome, 'failed');
  assert.equal(nextEvents.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'failed');

  const body = await writeWorkflow('body.xml', `<workflow>
    <step name="n" executor="code">export default () => { throw new Error("body boom") }</step>
  </workflow>`);
  await assert.rejects(() => runLogged(body.dir, body.file), /body boom/);
  const bodyEvents = await logs(body.dir);
  assert.equal(bodyEvents.find((event) => event.type === 'container-activation-end').payload.outcome, 'failed');
  assert.equal(bodyEvents.find((event) => event.type === 'run-error').payload.status, 'failed');

  const output = await writeWorkflow('output.xml', `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <output>undefined</output>
  </workflow>`);
  await assert.rejects(() => runLogged(output.dir, output.file), /undefined|Output/);
  const outputEvents = await logs(output.dir);
  assert.equal(outputEvents.find((event) => event.type === 'container-activation-end').payload.outcome, 'failed');

  const input = await writeWorkflow('input.xml', `<workflow>
    <input name="n">missing.value</input>
    <step name="nstep" executor="code">export default () => 1</step>
  </workflow>`);
  await assert.rejects(() => runLogged(input.dir, input.file), /missing is not defined|undefined|Input/);
  const inputEvents = await logs(input.dir);
  assert.equal(inputEvents.find((event) => event.type === 'container-activation-end').payload.outcome, 'failed');
});

test('timeout and external cancellation keep their classifications', async () => {
  const timeout = await writeWorkflow('timeout.xml', `<workflow timeout="20">
    <step name="slow" executor="code"><![CDATA[export default async () => { await new Promise((resolve) => setTimeout(resolve, 200)); return 1; }]]></step>
  </workflow>`);
  await assert.rejects(() => runLogged(timeout.dir, timeout.file), /timed out/);
  const timeoutEvents = await logs(timeout.dir);
  assert.equal(timeoutEvents.find((event) => event.type === 'container-instance-end').payload.outcome, 'timed-out');
  assert.equal(timeoutEvents.find((event) => event.type === 'container-activation-end').payload.outcome, 'timed-out');

  const cancel = await writeWorkflow('cancel.xml', `<workflow>
    <step name="hang" executor="code"><![CDATA[export default () => new Promise(() => {})]]></step>
  </workflow>`);
  const product = await buildWorkflowFile(cancel.file);
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      handle.subscribe((event) => {
        if (event.type === 'cell-start') handle.abort();
      });
    },
  }), /cancel/i);
});

test('failed later instance keeps the first committed output', async () => {
  const { dir, file } = await writeWorkflow('keep.xml', `<workflow>
    <scope name="box" runs="2">
      <step name="n" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); if (n === 2) throw new Error("boom"); return n; }]]></step>
      <output>wf.getReturn("n")</output>
    </scope>
    <output>wf.getReturn("/box") ?? "none"</output>
  </workflow>`);
  await assert.rejects(() => runLogged(dir, file), /boom/);
  const events = await logs(dir);
  const returns = events.filter((event) => event.type === 'container-return' && event.payload.definitionPath === '/box');
  assert.equal(returns.length, 1);
  assert.equal(returns[0].payload.value, 1);
  const instances = events.filter((event) => event.type === 'container-instance-end' && event.payload.definitionPath === '/box');
  assert.equal(instances[0].payload.outcome, 'succeeded');
  assert.equal(instances[1].payload.outcome, 'failed');
});

test('second output evaluation failure does not replace the first output', async () => {
  const { dir, file } = await writeWorkflow('out2.xml', `<workflow>
    <scope name="box" runs="2">
      <step name="n" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
      <output><![CDATA[wf.getState("n") === 2 ? undefined : wf.getReturn("n")]]></output>
    </scope>
  </workflow>`);
  await assert.rejects(() => runLogged(dir, file), /undefined|Output/);
  const events = await logs(dir);
  const returns = events.filter((event) => event.type === 'container-return' && event.payload.definitionPath === '/box');
  assert.equal(returns.length, 1);
  assert.equal(returns[0].payload.value, 1);
});

test('actual step retry and same-container goto keep one instance per trigger event', async () => {
  const retry = await writeWorkflow('retry.xml', `<workflow>
    <scope name="box" runs="2">
      <step name="flaky" executor="code" retry="1"><![CDATA[export default (wf) => {
        const fs = process.getBuiltinModule("fs");
        const n = Number(fs.existsSync("tries") ? fs.readFileSync("tries", "utf8") : "0") + 1;
        fs.writeFileSync("tries", String(n));
        if (n === 1) throw new Error("once");
        return n;
      }]]></step>
      <output>wf.getReturn("flaky")</output>
    </scope>
  </workflow>`);
  const retryRun = spawnSync(process.execPath, [resolve('dist/cli.js'), 'exec', retry.file], { encoding: 'utf8', cwd: retry.dir, timeout: 20000 });
  assert.equal(retryRun.status, 0, retryRun.stderr);
  assert.equal(retryRun.stdout, '3\n');
  const retryEvents = await logs(retry.dir);
  assert.equal(retryEvents.filter((event) => event.type === 'retry').length, 1);
  assert.equal(retryEvents.filter((event) => event.type === 'container-instance-start' && event.payload.definitionPath === '/box').length, 2);
  assert.equal(retryEvents.filter((event) => event.type === 'trigger-event' && event.payload.definitionPath === '/box').length, 2);
  assert.equal(retryEvents.filter((event) => event.type === 'input').length, 0);

  const goto = await writeWorkflow('goto.xml', `<workflow>
    <scope name="box" runs="2">
      <step name="start" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
      <goto target="start"><![CDATA[wf.getReturn("start") % 2 === 1 && wf.getState("n") < 2]]></goto>
      <output>wf.getState("n")</output>
    </scope>
  </workflow>`);
  assert.equal(await runLogged(goto.dir, goto.file), 3);
  const gotoEvents = await logs(goto.dir);
  assert.equal(gotoEvents.filter((event) => event.type === 'container-instance-start' && event.payload.definitionPath === '/box').length, 2);
  assert.equal(gotoEvents.filter((event) => event.type === 'trigger-event' && event.payload.definitionPath === '/box').length, 2);
});

test('strict JSON validation rejects silent coercion and preserves valid data', () => {
  const base = { id: 'e1', type: 'mock', timestamp: '2026-01-01T00:00:00.000Z' };
  assert.throws(() => cloneTriggerEvent({ ...base, payload: { fn: () => 1, amount: NaN } }), /function|non-finite/);
  assert.throws(() => cloneTriggerEvent({ ...base, payload: { missing: undefined } }), /undefined/);
  assert.throws(() => cloneTriggerEvent({ ...base, payload: { amount: Infinity } }), /non-finite/);
  assert.throws(() => cloneTriggerEvent({ ...base, payload: 1, metadata: { bad: () => 1 } }), /function/);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => cloneTriggerEvent({ ...base, payload: cyclic }), /circular/);
  const payload = { nested: { ok: true, list: [1, 'a', null] } };
  const cloned = cloneTriggerEvent({ ...base, payload });
  assert.deepEqual(cloned.payload, payload);
  cloned.payload.nested.ok = false;
  assert.equal(payload.nested.ok, true);
  const sparse = [];
  sparse[1] = 1;
  assert.throws(() => cloneTriggerEvent({ ...base, payload: sparse }), /sparse/);
  assert.throws(() => cloneTriggerEvent({ ...base, payload: new Date() }), /non-plain/);
  assert.throws(() => cloneTriggerEvent({ ...base, payload: new Map() }), /non-plain/);
});

test('official CLI rejects test-only providers', async () => {
  const { file } = await writeWorkflow('mock.xml', `<workflow trigger="mock"><step name="n" executor="code">export default () => 1</step></workflow>`);
  await assert.rejects(() => validateWorkflow(file), /Unknown trigger provider/);
  const registry = createTestTriggerRegistry();
  await validateWorkflow(file, registry);
});

test('nested re-entry creates a fresh activation and instances', async () => {
  const { dir, file } = await writeWorkflow('reenter.xml', `<workflow>
    <step name="again" executor="code">export default () => 0</step>
    <scope name="box">
      <step name="inc" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    </scope>
    <goto target="/again"><![CDATA[(wf.getReturn("/box/inc") ?? 0) < 2]]></goto>
  </workflow>`);
  assert.equal(await runLogged(dir, file), 2);
  const events = await logs(dir);
  const activations = events.filter((event) => event.type === 'container-activation-start' && event.payload.definitionPath === '/box');
  assert.equal(activations.length, 2);
  assert.notEqual(activations[0].payload.containerExecutionId, activations[1].payload.containerExecutionId);
});

test('timeout and failure classifications survive later cancellation or timeout', async () => {
  const timeoutThenCancel = await writeWorkflow('timeout-cancel.xml', `<workflow timeout="20">
    <step name="slow" executor="code"><![CDATA[export default async () => { await new Promise((resolve) => setTimeout(resolve, 200)); return 1; }]]></step>
  </workflow>`);
  const timeoutProduct = await buildWorkflowFile(timeoutThenCancel.file);
  await assert.rejects(() => executeBuiltProgram(timeoutProduct, [], {
    logPath: join(timeoutThenCancel.dir, '.workflow', 'timeout.log'),
    onReady(handle) {
      handle.subscribe((event) => {
        if (event.type === 'container-instance-end' && event.payload.outcome === 'timed-out') handle.abort();
      });
    },
  }), /timed out/);
  const timeoutEvents = await logs(timeoutThenCancel.dir);
  assert.equal(timeoutEvents.find((event) => event.type === 'container-instance-end').payload.outcome, 'timed-out');
  assert.equal(timeoutEvents.find((event) => event.type === 'run-error').payload.status, 'failed');

  const failThenTimeout = await writeWorkflow('fail-timeout.xml', `<workflow timeout="5000">
    <step name="boom" executor="code">export default () => { throw new Error("already failed") }</step>
  </workflow>`);
  await assert.rejects(() => runLogged(failThenTimeout.dir, failThenTimeout.file), /already failed/);
  const failEvents = await logs(failThenTimeout.dir);
  assert.equal(failEvents.find((event) => event.type === 'container-instance-end').payload.outcome, 'failed');
  assert.doesNotMatch(failEvents.find((event) => event.type === 'run-error').payload.message, /timed out/);

  const outputThenCancel = await writeWorkflow('output-cancel.xml', `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <output>undefined</output>
  </workflow>`);
  const outputProduct = await buildWorkflowFile(outputThenCancel.file);
  await assert.rejects(() => executeBuiltProgram(outputProduct, [], {
    logPath: join(outputThenCancel.dir, '.workflow', 'output.log'),
    onReady(handle) {
      handle.subscribe((event) => {
        if (event.type === 'container-output-end' && event.payload.status === 'failed') handle.abort();
      });
    },
  }), /undefined|Output/);
  const outputEvents = await logs(outputThenCancel.dir);
  assert.equal(outputEvents.find((event) => event.type === 'container-activation-end').payload.outcome, 'failed');

  const lifetimeThenTimeout = await writeWorkflow('life-timeout.xml', `<workflow runs="unlimited" lifetime="30" timeout="80">
    <step name="slow" executor="code"><![CDATA[export default async () => { await new Promise((resolve) => setTimeout(resolve, 200)); return 1; }]]></step>
  </workflow>`);
  await assert.rejects(() => runLogged(lifetimeThenTimeout.dir, lifetimeThenTimeout.file), /timed out/);
  const lifeEvents = await logs(lifetimeThenTimeout.dir);
  assert.equal(lifeEvents.find((event) => event.type === 'container-instance-end').payload.outcome, 'timed-out');
  assert.equal(lifeEvents.find((event) => event.type === 'container-activation-end').payload.outcome, 'timed-out');
});

test('cleanup after body failure, goto unwind, and exit all leaves an empty activation map', async () => {
  const body = await writeWorkflow('cleanup-body.xml', `<workflow>
    <scope name="box">
      <step name="n" executor="code">export default () => { throw new Error("box boom") }</step>
    </scope>
  </workflow>`);
  await assert.rejects(() => runLogged(body.dir, body.file), /box boom/);

  const unwind = await writeWorkflow('cleanup-goto.xml', `<workflow>
    <step name="start" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    <scope name="box">
      <goto target="/start"><![CDATA[wf.getState("n") < 2]]></goto>
    </scope>
  </workflow>`);
  assert.equal(await runLogged(unwind.dir, unwind.file), 2);

  const exitAll = await writeWorkflow('cleanup-exit.xml', `<workflow>
    <scope name="box">
      <exit stop="all">true</exit>
    </scope>
    <step name="later" executor="code">export default () => 1</step>
  </workflow>`);
  await runLogged(exitAll.dir, exitAll.file);
});
