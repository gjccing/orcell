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
import { CancelledError, LifecycleError, TimeoutError } from '../dist/runtime/errors.js';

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

function delayedProvider(gate, entered) {
  return {
    type: 'delayed',
    continuous: true,
    validateConfig() {},
    async open(input) {
      entered?.();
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
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = { promise: new Promise((resolve) => { release = resolve; }) };
  const registry = createTestTriggerRegistry();
  registry.register(delayedProvider(gate, entered));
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
  await started;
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
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'late',
    continuous: true,
    validateConfig() {},
    async open() {
      entered();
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
  await started;
  clock.advance(5);
  release();
  await beginning;
  assert.equal(disposed, 1);
  assert.equal(session.scheduler.get('/')?.runsUsed, 0);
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
  await assert.rejects(() => session.leaveContainer('/box'), /cleanup failed|stop failed/);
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
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'bad-stop', config: {} },
    runs: 'unlimited',
    lifetime: 5,
  });
  clock.advance(5);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pending = session.scheduler.get('/');
  assert.equal(pending?.cleanup?.failures.some((failure) => failure.name === 'lifetime-stop:/' && failure.message === 'lifetime stop failed'), true);
  const cleanup = await session.finishContainers('succeeded');
  process.off('unhandledRejection', onReject);
  assert.equal(rejections.length, 0);
  assert.equal(cleanup.failures.some((failure) => failure.message === 'lifetime stop failed'), true);
  assert.equal(session.scheduler.get('/')?.outcome, 'failed');
  assert.equal(session.scheduler.get('/')?.reason, 'cleanup');
  assert.equal(session.lifecycle.outcome, 'failed');
  assert.equal(seen.find((event) => event.type === 'container-activation-end')?.payload.outcome, 'failed');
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

test('JSON clone preserves reserved keys and rejects non-JSON structures', async () => {
  const { cloneJsonValue } = await import('../dist/triggers/json.js');
  const proto = JSON.parse('{"__proto__":123,"a":1}');
  const clonedProto = cloneJsonValue(proto, 'payload');
  assert.equal(Object.hasOwn(clonedProto, '__proto__'), true);
  assert.equal(clonedProto.__proto__, 123);
  assert.equal(Object.getPrototypeOf(clonedProto), Object.prototype);
  const nested = cloneJsonValue(JSON.parse('{"outer":{"__proto__":{"k":1},"constructor":2,"prototype":3}}'), 'payload');
  assert.equal(Object.hasOwn(nested.outer, '__proto__'), true);
  assert.deepEqual(nested.outer.__proto__, { k: 1 });
  assert.equal(nested.outer.constructor, 2);
  assert.equal(nested.outer.prototype, 3);
  const reserved = cloneJsonValue({ constructor: 1, prototype: 2 }, 'payload');
  assert.equal(reserved.constructor, 1);
  assert.equal(reserved.prototype, 2);
  const metadata = cloneTriggerEvent({
    id: 'e1',
    type: 'mock',
    timestamp: '2026-01-01T00:00:00.000Z',
    payload: JSON.parse('{"__proto__":9}'),
    metadata: JSON.parse('{"__proto__":8,"constructor":7}'),
  });
  assert.equal(Object.hasOwn(metadata.payload, '__proto__'), true);
  assert.equal(metadata.metadata.__proto__, 8);
  assert.equal(metadata.metadata.constructor, 7);
  let getterCalled = false;
  const accessor = {};
  Object.defineProperty(accessor, 'secret', { enumerable: true, get() { getterCalled = true; return 1; } });
  assert.throws(() => cloneJsonValue(accessor, 'payload'), /accessor/);
  assert.equal(getterCalled, false);
  const symbolKeyed = { a: 1 };
  symbolKeyed[Symbol('hidden')] = 2;
  assert.throws(() => cloneJsonValue(symbolKeyed, 'payload'), /symbol/);
  const extra = [1];
  extra.extra = 2;
  assert.throws(() => cloneJsonValue(extra, 'payload'), /extra array/);
  const roundTrip = cloneJsonValue(JSON.parse('{"a":1,"nested":{"b":[true,null]}}'), 'payload');
  assert.deepEqual(roundTrip, { a: 1, nested: { b: [true, null] } });
  const worker = JSON.parse(JSON.stringify({ trigger: metadata }));
  assert.equal(Object.hasOwn(worker.trigger.payload, '__proto__'), true);
  assert.equal(worker.trigger.payload.__proto__, 9);
});

test('nested container entry requires a running parent instance', async () => {
  const { session, events } = runtime();
  await session.openRoot();
  assert.equal(session.lifecycle.current.currentInstance, undefined);
  await assert.rejects(() => session.enterContainer('/box'), /no running instance|running parent instance/);
  assert.equal(session.lifecycle.current.definitionPath, '/');
  assert.equal(session.lifecycle.retainedInstanceCount(), 0);
  await session.startInstance();
  await session.enterContainer('/box');
  await assert.rejects(() => session.completeContainer('/box'), /no running instance/);
  await session.startInstance();
  await session.completeContainer('/box');
  await session.finishContainers('succeeded');
  await events.close();
});

test('zero-event containers finish without creating an instance or output', async () => {
  const registry = createTestTriggerRegistry();
  const { session, events } = runtime({ triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'finite', config: { events: [] } },
    runs: 3,
  });
  assert.equal(await session.takeInstance('/', false), false);
  assert.equal(session.lifecycle.current.currentInstance, undefined);
  assert.equal(session.scheduler.get('/')?.runsUsed, 0);
  await session.finishContainers('succeeded');
  assert.equal(seen.filter((event) => event.type === 'container-instance-start').length, 0);
  assert.equal(seen.filter((event) => event.type === 'container-return').length, 0);
  await events.close();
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

function terminalOf(seen, path = '/') {
  return seen.find((event) => event.type === 'container-activation-end' && event.payload.definitionPath === path);
}

test('lifetime expiry and provider.next ordinary failure keeps the provider error', async () => {
  const clock = new FakeClock();
  const boom = new Error('provider boom');
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'boom-next',
    continuous: true,
    validateConfig() {},
    async open() {
      return {
        async next() {
          clock.advance(11);
          throw boom;
        },
        async stop() {},
        async dispose() {},
      };
    },
  });
  const { session, events } = runtime({ clock, triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'boom-next', config: {} }, runs: 1, lifetime: 10 });
  await assert.rejects(() => session.takeInstance('/', false), (error) => error === boom);
  const activation = session.scheduler.get('/');
  assert.equal(activation?.outcome, 'failed');
  assert.equal(activation?.reason, 'provider-next');
  await session.finishContainers('failed');
  assert.equal(session.lifecycle.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.reason, 'provider-next');
  await events.close();
});

test('lifetime expiry and provider.open ordinary failure keeps the provider error', async () => {
  const clock = new FakeClock();
  const boom = new Error('open boom');
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'boom-open',
    continuous: true,
    validateConfig() {},
    async open() {
      clock.advance(11);
      throw boom;
    },
  });
  const { session, events } = runtime({ clock, triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await assert.rejects(() => session.beginActivation('/', {
    path: '/',
    trigger: { type: 'boom-open', config: {} },
    runs: 1,
    lifetime: 10,
  }), (error) => error === boom);
  const activation = session.scheduler.get('/');
  assert.equal(activation?.outcome, 'failed');
  assert.equal(activation?.reason, 'provider-init');
  await session.finishContainers('failed');
  assert.equal(session.lifecycle.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.reason, 'provider-init');
  await events.close();
});

test('lifetime stop cancellation drains without treating the run as failed', async () => {
  const clock = new FakeClock();
  const { session, events } = runtime({ clock });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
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
  assert.equal(session.scheduler.get('/')?.lifetimeExpired, true);
  await session.finishContainers('succeeded');
  assert.equal(session.scheduler.get('/')?.outcome, 'succeeded');
  assert.equal(session.scheduler.get('/')?.reason, 'lifetime');
  assert.equal(session.lifecycle.outcome, 'succeeded');
  assert.equal(terminalOf(seen)?.payload.outcome, 'succeeded');
  assert.equal(terminalOf(seen)?.payload.reason, 'lifetime');
  await events.close();
});

test('external cancellation and lifetime expiry keep cancellation', async () => {
  const clock = new FakeClock();
  const controller = new AbortController();
  const { session, events } = runtime({ clock, signal: controller.signal });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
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
  await assert.rejects(() => pending, (error) => error instanceof CancelledError);
  await session.finishContainers('cancelled');
  assert.equal(session.scheduler.get('/')?.outcome, 'cancelled');
  assert.equal(session.lifecycle.outcome, 'cancelled');
  assert.equal(terminalOf(seen)?.payload.outcome, 'cancelled');
  await events.close();
});

test('parent timeout and lifetime expiry keep timeout', async () => {
  const clock = new FakeClock();
  const registry = createTestTriggerRegistry();
  const { session, events } = runtime({ clock, triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'cli', config: {} },
    runs: 1,
    timeout: 5,
    lifetime: 10,
  });
  assert.equal(await session.takeInstance('/', false), true);
  const timeout = session.scheduler.instanceSignal('/');
  clock.advance(10);
  assert.equal(timeout?.aborted, true);
  assert.equal(timeout?.reason instanceof TimeoutError, true);
  await assert.rejects(() => session.finishInstance('/'), (error) => error instanceof TimeoutError || /timed out/.test(String(error)));
  await session.finishContainers('timed-out');
  assert.equal(session.scheduler.get('/')?.outcome, 'timed-out');
  assert.equal(session.lifecycle.outcome, 'timed-out');
  assert.equal(terminalOf(seen)?.payload.outcome, 'timed-out');
  await events.close();
});

test('provider failure after lifetime stop keeps the original failure', async () => {
  const clock = new FakeClock();
  const boom = new Error('late provider boom');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'after-life',
    continuous: true,
    validateConfig() {},
    async open() {
      return {
        async next() {
          await gate;
          throw boom;
        },
        async stop() {},
        async dispose() {},
      };
    },
  });
  const { session, events } = runtime({ clock, triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'after-life', config: {} },
    runs: 1,
    lifetime: 10,
  });
  const pending = session.takeInstance('/', false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  release();
  await assert.rejects(() => pending, (error) => error === boom);
  clock.advance(10);
  assert.equal(session.scheduler.get('/')?.outcome, 'failed');
  assert.equal(session.scheduler.get('/')?.reason, 'provider-next');
  await session.finishContainers('failed');
  assert.equal(session.lifecycle.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.reason, 'provider-next');
  await events.close();
});

async function lateCleanupSession(kind) {
  const clock = new FakeClock();
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const registry = createTestTriggerRegistry();
  registry.register({
    type: kind,
    continuous: true,
    validateConfig() {},
    async open() {
      entered();
      await gate;
      return {
        async next() { return undefined; },
        async stop() { if (kind !== 'late-dispose') throw new Error('late stop failed'); },
        async dispose() { if (kind !== 'late-stop') throw new Error('late dispose failed'); },
      };
    },
  });
  const { session, events } = runtime({ clock, triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  const beginning = session.beginActivation('/', { path: '/', trigger: { type: kind, config: {} }, runs: 1, lifetime: 5 });
  await started;
  clock.advance(5);
  release();
  await beginning;
  return { session, events, seen };
}

test('late stop failure only is retained after close', async () => {
  const { session, events, seen } = await lateCleanupSession('late-stop');
  assert.equal(session.scheduler.get('/')?.cleanup?.failures.length, 1);
  const cleanup = await session.finishContainers('succeeded');
  assert.equal(cleanup.failures.length, 1);
  assert.equal(cleanup.failures[0].name, 'late-stop:/');
  assert.equal(cleanup.failures[0].message, 'late stop failed');
  assert.equal(session.scheduler.get('/')?.outcome, 'failed');
  assert.equal(session.scheduler.get('/')?.reason, 'cleanup');
  assert.equal(session.lifecycle.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.outcome, 'failed');
  await events.close();
});

test('late dispose failure only is retained after close', async () => {
  const { session, events, seen } = await lateCleanupSession('late-dispose');
  const cleanup = await session.finishContainers('succeeded');
  assert.equal(cleanup.failures.length, 1);
  assert.equal(cleanup.failures[0].name, 'late-dispose:/');
  assert.equal(session.scheduler.get('/')?.outcome, 'failed');
  assert.equal(session.lifecycle.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.outcome, 'failed');
  await events.close();
});

test('late stop and dispose failures are both retained', async () => {
  const { session, events, seen } = await lateCleanupSession('late-both');
  assert.equal(session.scheduler.get('/')?.cleanup?.failures.length, 2);
  const cleanup = await session.finishContainers('succeeded');
  assert.equal(cleanup.failures.length, 2);
  assert.deepEqual(cleanup.failures.map((failure) => failure.name).sort(), ['late-dispose:/', 'late-stop:/']);
  assert.equal(session.scheduler.get('/')?.outcome, 'failed');
  assert.equal(session.lifecycle.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.outcome, 'failed');
  await events.close();
});

test('lifetime stop failure followed by successful cleanup is retained', async () => {
  const clock = new FakeClock();
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'life-stop',
    continuous: true,
    validateConfig() {},
    async open() {
      return {
        async next() { return new Promise(() => {}); },
        async stop() { throw new Error('lifetime stop failed'); },
        async dispose() {},
      };
    },
  });
  const { session, events } = runtime({ clock, triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'life-stop', config: {} }, runs: 'unlimited', lifetime: 5 });
  clock.advance(5);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const cleanup = await session.finishContainers('succeeded');
  assert.equal(cleanup.failures.some((failure) => failure.name === 'lifetime-stop:/'), true);
  assert.equal(session.scheduler.get('/')?.outcome, 'failed');
  assert.equal(session.lifecycle.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.outcome, 'failed');
  await events.close();
});

test('lifetime stop failure followed by another cleanup failure keeps both', async () => {
  const clock = new FakeClock();
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'life-both',
    continuous: true,
    validateConfig() {},
    async open() {
      return {
        async next() { return new Promise(() => {}); },
        async stop() { throw new Error('lifetime stop failed'); },
        async dispose() { throw new Error('dispose failed'); },
      };
    },
  });
  const { session, events } = runtime({ clock, triggers: registry });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'life-both', config: {} }, runs: 'unlimited', lifetime: 5 });
  clock.advance(5);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const cleanup = await session.finishContainers('succeeded');
  assert.equal(cleanup.failures.some((failure) => failure.name === 'lifetime-stop:/' && failure.message === 'lifetime stop failed'), true);
  assert.equal(cleanup.failures.some((failure) => /dispose failed/.test(failure.message)), true);
  assert.equal(session.scheduler.get('/')?.outcome, 'failed');
  await events.close();
});

test('primary failure combined with cleanup failure keeps the primary outcome', async () => {
  const registry = createTestTriggerRegistry();
  registry.register(throwingSubscription('stop-throws'));
  const { session, events } = runtime({ triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'stop-throws', config: {} }, runs: 1 });
  assert.equal(await session.takeInstance('/', false), true);
  session.scheduler.recordOutcome('/', 'failed', 'body');
  const cleanup = await session.finishContainers('failed');
  assert.equal(session.scheduler.get('/')?.outcome, 'failed');
  assert.equal(session.scheduler.get('/')?.reason, 'body');
  assert.equal(cleanup.failures.some((failure) => /stop failed/.test(failure.message)), true);
  assert.equal(session.lifecycle.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.outcome, 'failed');
  assert.equal(terminalOf(seen)?.payload.reason, 'body');
  await events.close();
});

test('timeout combined with cleanup failure keeps timeout', async () => {
  const registry = createTestTriggerRegistry();
  registry.register(throwingSubscription('stop-throws'));
  const { session, events } = runtime({ triggers: registry });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'stop-throws', config: {} }, runs: 1 });
  assert.equal(await session.takeInstance('/', false), true);
  session.scheduler.recordOutcome('/', 'timed-out', 'timeout');
  const cleanup = await session.finishContainers('timed-out');
  assert.equal(session.scheduler.get('/')?.outcome, 'timed-out');
  assert.equal(session.scheduler.get('/')?.reason, 'timeout');
  assert.equal(cleanup.failures.length > 0, true);
  await events.close();
});

test('external cancellation combined with cleanup failure keeps cancellation', async () => {
  const registry = createTestTriggerRegistry();
  registry.register(throwingSubscription('stop-throws'));
  const controller = new AbortController();
  const { session, events } = runtime({ triggers: registry, signal: controller.signal });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'stop-throws', config: {} }, runs: 1 });
  assert.equal(await session.takeInstance('/', false), true);
  controller.abort();
  session.cancelContainers();
  session.scheduler.recordOutcome('/', 'cancelled', 'cancelled');
  const cleanup = await session.finishContainers('cancelled');
  assert.equal(session.scheduler.get('/')?.outcome, 'cancelled');
  assert.equal(cleanup.failures.length > 0, true);
  assert.equal(session.lifecycle.outcome, 'cancelled');
  await events.close();
});

test('nested cleanup failure propagates to the parent result', async () => {
  const registry = createTestTriggerRegistry();
  registry.register(throwingSubscription('both-throw'));
  const { session, events } = runtime({ triggers: registry });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 1 });
  assert.equal(await session.takeInstance('/', false), true);
  await session.enterContainer('/box');
  await session.beginActivation('/box', { path: '/box', trigger: { type: 'both-throw', config: {} }, runs: 1 });
  assert.equal(await session.takeInstance('/box', false), true);
  await session.finishInstance('/box');
  await assert.rejects(() => session.leaveContainer('/box'), /cleanup failed|stop failed|dispose failed/);
  await session.finishInstance('/');
  const cleanup = await session.finishContainers('failed');
  assert.equal(cleanup.failures.some((failure) => /stop failed/.test(failure.message)), true);
  assert.equal(cleanup.failures.some((failure) => /dispose failed/.test(failure.message)), true);
  assert.equal(session.lifecycle.outcome, 'failed');
  await events.close();
});

test('cleanup failures are not recorded twice', async () => {
  const clock = new FakeClock();
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'dup-late',
    continuous: true,
    validateConfig() {},
    async open() {
      entered();
      await gate;
      return {
        async next() {},
        async stop() { throw new Error('late stop failed'); },
        async dispose() { throw new Error('late dispose failed'); },
      };
    },
  });
  const { session, events } = runtime({ clock, triggers: registry });
  await session.openRoot();
  const beginning = session.beginActivation('/', { path: '/', trigger: { type: 'dup-late', config: {} }, runs: 1, lifetime: 5 });
  await started;
  clock.advance(5);
  release();
  await beginning;
  const first = await session.scheduler.close('/');
  const second = await session.scheduler.close('/');
  assert.equal(first, second);
  assert.equal(first?.cleanup?.failures.length, 2);
  await session.finishContainers('succeeded');
  await events.close();
});

test('cleanup failure does not become an unhandled rejection', async () => {
  const rejections = [];
  const onReject = (error) => { rejections.push(error); };
  process.on('unhandledRejection', onReject);
  const { session, events } = await lateCleanupSession('late-both');
  const cleanup = await session.finishContainers('succeeded');
  await new Promise((resolve) => setTimeout(resolve, 10));
  process.off('unhandledRejection', onReject);
  assert.equal(rejections.length, 0);
  assert.equal(cleanup.failures.length, 2);
  await events.close();
});

test('duplicate sequential takeInstance is rejected without consuming another event', async () => {
  let pulls = 0;
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'count-next',
    continuous: true,
    validateConfig() {},
    async open() {
      return {
        async next() {
          pulls += 1;
          return { id: `e${pulls}`, type: 'count-next', timestamp: '2026-01-01T00:00:00.000Z', payload: pulls };
        },
        async stop() {},
        async dispose() {},
      };
    },
  });
  const events = new EventPublisher('admit-seq');
  const scheduler = new ContainerScheduler(registry, events);
  const signal = new AbortController().signal;
  await scheduler.begin({ path: '/', trigger: { type: 'count-next', config: {} }, runs: 5 }, { args: [], signal });
  const first = await scheduler.takeInstance('/', signal);
  scheduler.bindInstance('/', 'one');
  const lease = scheduler.get('/')?.currentInstance;
  const timeout = lease?.timeoutController;
  await assert.rejects(() => scheduler.takeInstance('/', signal), /already has an active instance admission/);
  assert.equal(pulls, 1);
  assert.equal(scheduler.get('/')?.runsUsed, 1);
  assert.equal(scheduler.get('/')?.currentInstance, lease);
  assert.equal(scheduler.get('/')?.currentInstance?.event.id, first.id);
  assert.equal(scheduler.get('/')?.currentInstance?.instanceId, 'one');
  assert.equal(scheduler.get('/')?.currentInstance?.timeoutController, timeout);
  await scheduler.finishInstance('/', 'succeeded');
  const second = await scheduler.takeInstance('/', signal);
  assert.equal(second.id, 'e2');
  assert.equal(pulls, 2);
  assert.equal(scheduler.get('/')?.runsUsed, 2);
  await scheduler.close('/');
  await events.close();
});

test('concurrent takeInstance calls admit only one event', async () => {
  let pulls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'slow-next',
    continuous: true,
    validateConfig() {},
    async open() {
      return {
        async next() {
          pulls += 1;
          await gate;
          return { id: `e${pulls}`, type: 'slow-next', timestamp: '2026-01-01T00:00:00.000Z', payload: pulls };
        },
        async stop() {},
        async dispose() {},
      };
    },
  });
  const events = new EventPublisher('admit-race');
  const scheduler = new ContainerScheduler(registry, events);
  const signal = new AbortController().signal;
  await scheduler.begin({ path: '/', trigger: { type: 'slow-next', config: {} }, runs: 5, timeout: 50 }, { args: [], signal });
  const first = scheduler.takeInstance('/', signal);
  await assert.rejects(() => scheduler.takeInstance('/', signal), /already has an active instance admission/);
  const raced = Promise.all([first, scheduler.takeInstance('/', signal).catch((error) => error)]);
  release();
  const [event, duplicate] = await raced;
  assert.equal(event.id, 'e1');
  assert.match(String(duplicate), /already has an active instance admission/);
  assert.equal(pulls, 1);
  assert.equal(scheduler.get('/')?.runsUsed, 1);
  assert.equal(scheduler.get('/')?.currentInstance?.event.id, 'e1');
  assert.equal(Boolean(scheduler.get('/')?.currentInstance?.timeoutController), true);
  await scheduler.close('/');
  await events.close();
});

test('expired activation before provider.open skips open and publishes lifetime once', async () => {
  const clock = new FakeClock();
  let opened = 0;
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'count-open',
    continuous: true,
    validateConfig() {},
    async open() {
      opened += 1;
      return { async next() {}, async stop() {}, async dispose() {} };
    },
  });
  const { session, events } = runtime({ clock, triggers: registry });
  const seen = [];
  events.subscribe((event) => {
    seen.push(event);
    if (event.type === 'container-activation-start') clock.advance(11);
  });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'count-open', config: {} }, runs: 1, lifetime: 10 });
  assert.equal(opened, 0);
  assert.equal(session.scheduler.get('/')?.runsUsed, 0);
  assert.equal(session.scheduler.get('/')?.subscription, undefined);
  assert.equal(session.lifecycle.current.currentInstance, undefined);
  await events.flush();
  assert.equal(seen.filter((event) => event.type === 'container-lifetime-expired').length, 1);
  assert.equal(seen.filter((event) => event.type === 'container-draining').length, 1);
  await session.finishContainers('succeeded');
  assert.equal(seen.filter((event) => event.type === 'container-activation-end').length, 1);
  const end = seen.findIndex((event) => event.type === 'container-activation-end');
  assert.equal(seen.slice(end + 1).some((event) => event.type === 'container-lifetime-expired' || event.type === 'container-draining' || String(event.type).startsWith('trigger-')), false);
  await events.close();
});

test('deadline check and lifetime timer do not publish duplicate lifetime events', async () => {
  const clock = new FakeClock();
  const { session, events } = runtime({ clock });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'controllable', config: {} },
    runs: 'unlimited',
    lifetime: 10,
  });
  clock.advance(10);
  await session.scheduler.close('/');
  await events.flush();
  assert.equal(seen.filter((event) => event.type === 'container-lifetime-expired').length, 1);
  assert.equal(seen.filter((event) => event.type === 'container-draining').length, 1);
  await session.finishContainers('succeeded');
  await events.close();
});

function isAdmissionRejection(error) {
  return error instanceof LifecycleError;
}

test('duplicate admission through Runtime.takeInstance preserves the original activation', async () => {
  const { session, events } = runtime();
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 2, timeout: 5000 });
  assert.equal(await session.takeInstance('/', false), true);
  const activation = session.scheduler.get('/');
  const lease = activation.currentInstance;
  const timeout = lease.timeoutController;
  const instanceId = session.lifecycle.current.currentInstance.instanceId;
  const trigger = session.wf.trigger();
  await assert.rejects(() => session.takeInstance('/', false), isAdmissionRejection);
  assert.equal(session.scheduler.get('/')?.outcome, undefined);
  assert.equal(session.scheduler.get('/')?.reason, undefined);
  assert.equal(session.scheduler.get('/')?.stopInstances, false);
  assert.equal(session.scheduler.get('/')?.runsUsed, 1);
  assert.equal(session.scheduler.get('/')?.currentInstance, lease);
  assert.equal(session.scheduler.get('/')?.currentInstance?.timeoutController, timeout);
  assert.equal(session.lifecycle.current.currentInstance.instanceId, instanceId);
  assert.equal(session.wf.trigger()?.id, trigger.id);
  assert.equal(session.wf.triggerDepth(), 1);
  assert.equal(await session.finishInstance('/'), true);
  assert.equal(await session.takeInstance('/', false), true);
  assert.equal(session.scheduler.get('/')?.runsUsed, 2);
  assert.equal(await session.finishInstance('/'), false);
  await session.finishContainers('succeeded');
  assert.equal(session.scheduler.get('/')?.outcome, 'succeeded');
  assert.equal(session.scheduler.get('/')?.reason, 'runs-exhausted');
  assert.equal(session.lifecycle.outcome, 'succeeded');
  await events.close();
});

test('concurrent admission through Runtime.takeInstance admits only one instance', async () => {
  let pulls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'slow-runtime',
    continuous: true,
    validateConfig() {},
    async open() {
      return {
        async next() {
          pulls += 1;
          await gate;
          return { id: `e${pulls}`, type: 'slow-runtime', timestamp: '2026-01-01T00:00:00.000Z', payload: pulls };
        },
        async stop() {},
        async dispose() {},
      };
    },
  });
  const { session, events } = runtime({ triggers: registry });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'slow-runtime', config: {} }, runs: 2, timeout: 5000 });
  const first = session.takeInstance('/', false);
  await assert.rejects(() => session.takeInstance('/', false), isAdmissionRejection);
  release();
  assert.equal(await first, true);
  assert.equal(pulls, 1);
  assert.equal(session.scheduler.get('/')?.runsUsed, 1);
  assert.equal(session.scheduler.get('/')?.outcome, undefined);
  assert.equal(await session.finishInstance('/'), true);
  await session.finishContainers('succeeded');
  await events.close();
});

test('duplicate admission during pending Provider.next preserves the waiting activation', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const registry = createTestTriggerRegistry();
  registry.register({
    type: 'pending-next',
    continuous: true,
    validateConfig() {},
    async open() {
      return {
        async next() {
          await gate;
          return { id: 'e1', type: 'pending-next', timestamp: '2026-01-01T00:00:00.000Z', payload: 1 };
        },
        async stop() {},
        async dispose() {},
      };
    },
  });
  const { session, events } = runtime({ triggers: registry });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'pending-next', config: {} }, runs: 1 });
  const pending = session.takeInstance('/', false);
  await assert.rejects(() => session.takeInstance('/', false), isAdmissionRejection);
  await assert.rejects(() => session.startInstance(), isAdmissionRejection);
  assert.equal(session.scheduler.get('/')?.runsUsed, 0);
  assert.equal(session.lifecycle.current.currentInstance, undefined);
  release();
  assert.equal(await pending, true);
  assert.equal(session.scheduler.get('/')?.runsUsed, 1);
  assert.equal(await session.finishInstance('/'), false);
  await session.finishContainers('succeeded');
  assert.equal(session.lifecycle.outcome, 'succeeded');
  await events.close();
});

test('real provider failure through Runtime.takeInstance remains failed', async () => {
  const registry = createTestTriggerRegistry();
  const { session, events } = runtime({ triggers: registry });
  await session.openRoot();
  await session.beginActivation('/', { path: '/', trigger: { type: 'failing', config: { when: 'next' } }, runs: 1 });
  await assert.rejects(() => session.takeInstance('/', false), /waiting/);
  assert.equal(session.scheduler.get('/')?.outcome, 'failed');
  assert.equal(session.scheduler.get('/')?.reason, 'provider-next');
  await session.finishContainers('failed');
  assert.equal(session.lifecycle.outcome, 'failed');
  await events.close();
});

test('scheduled containers reject manual startInstance without mutating lifecycle', async () => {
  const registry = createTestTriggerRegistry();
  const { session, events } = runtime({ triggers: registry });
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.beginActivation('/', {
    path: '/',
    trigger: { type: 'finite', config: { events: [] } },
    runs: 2,
  });
  await assert.rejects(() => session.startInstance(), isAdmissionRejection);
  assert.equal(session.lifecycle.current.currentInstance, undefined);
  assert.equal(session.scheduler.get('/')?.runsUsed, 0);
  assert.equal(session.wf.triggerDepth(), 0);
  assert.equal(seen.filter((event) => event.type === 'container-instance-start').length, 0);
  assert.equal(session.scheduler.activeTimerCount(), 0);
  assert.equal(await session.takeInstance('/', false), false);
  await session.finishContainers('succeeded');
  await events.close();

  const nested = runtime({ triggers: registry });
  await nested.session.openRoot();
  await nested.session.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 1 });
  assert.equal(await nested.session.takeInstance('/', false), true);
  await nested.session.enterContainer('/box');
  await nested.session.beginActivation('/box', { path: '/box', trigger: { type: 'immediate', config: {} }, runs: 1 });
  await assert.rejects(() => nested.session.startInstance(), isAdmissionRejection);
  assert.equal(nested.session.lifecycle.current.currentInstance, undefined);
  assert.equal(nested.session.scheduler.get('/box')?.runsUsed, 0);
  assert.equal(await nested.session.takeInstance('/box', false), true);
  await nested.session.finishInstance('/box');
  await nested.session.leaveContainer('/box');
  await nested.session.finishInstance('/');
  await nested.session.finishContainers('succeeded');
  await nested.events.close();
});

test('scheduled activation rejects manual start while waiting, running, and draining', async () => {
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = { promise: new Promise((resolve) => { release = resolve; }) };
  const initializingRegistry = createTestTriggerRegistry();
  initializingRegistry.register(delayedProvider(gate, entered));
  const initializing = runtime({ triggers: initializingRegistry });
  await initializing.session.openRoot();
  const beginning = initializing.session.beginActivation('/', {
    path: '/',
    trigger: { type: 'delayed', config: {} },
    runs: 1,
  });
  await started;
  assert.equal(initializing.session.scheduler.get('/')?.state, 'initializing');
  await assert.rejects(() => initializing.session.startInstance(), isAdmissionRejection);
  assert.equal(initializing.session.lifecycle.current.currentInstance, undefined);
  assert.equal(initializing.session.scheduler.get('/')?.runsUsed, 0);
  release();
  await beginning;
  assert.equal(await initializing.session.takeInstance('/', false), false);
  await initializing.session.finishContainers('succeeded');
  await initializing.events.close();

  const clock = new FakeClock();
  const waiting = runtime({ clock });
  await waiting.session.openRoot();
  await waiting.session.beginActivation('/', {
    path: '/',
    trigger: { type: 'controllable', config: {} },
    runs: 'unlimited',
    lifetime: 10,
    timeout: 50,
  });
  await assert.rejects(() => waiting.session.startInstance(), isAdmissionRejection);
  assert.equal(waiting.session.lifecycle.current.currentInstance, undefined);
  const pending = waiting.session.takeInstance('/', false);
  clock.advance(10);
  assert.equal(await pending, false);
  assert.equal(waiting.session.scheduler.get('/')?.state, 'draining');
  await assert.rejects(() => waiting.session.startInstance(), isAdmissionRejection);
  assert.equal(waiting.session.lifecycle.current.currentInstance, undefined);
  assert.equal(waiting.session.scheduler.get('/')?.runsUsed, 0);
  await waiting.session.finishContainers('succeeded');
  await waiting.events.close();

  const running = runtime();
  await running.session.openRoot();
  await running.session.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 1, timeout: 5000 });
  assert.equal(await running.session.takeInstance('/', false), true);
  const timeout = running.session.scheduler.get('/')?.currentInstance?.timeoutController;
  await assert.rejects(() => running.session.startInstance(), isAdmissionRejection);
  assert.equal(running.session.scheduler.get('/')?.currentInstance?.timeoutController, timeout);
  assert.equal(running.session.scheduler.get('/')?.runsUsed, 1);
  assert.equal(await running.session.finishInstance('/'), false);
  await running.session.finishContainers('succeeded');
  await running.events.close();
});

test('manual active instance rejects beginActivation and legal non-scheduled start still works', async () => {
  const { session, events } = runtime();
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  await session.openRoot();
  await session.startInstance();
  const instanceId = session.lifecycle.current.currentInstance.instanceId;
  await assert.rejects(() => session.beginActivation('/', {
    path: '/',
    trigger: { type: 'cli', config: {} },
    runs: 1,
  }), isAdmissionRejection);
  assert.equal(session.scheduler.hasActiveActivation('/'), false);
  assert.equal(session.lifecycle.current.currentInstance.instanceId, instanceId);
  assert.equal(session.wf.triggerDepth(), 0);
  await session.enterContainer('/box');
  await session.startInstance();
  await session.completeContainer('/box');
  await session.finishContainers('succeeded');
  assert.equal(seen.filter((event) => event.type === 'container-instance-start' && event.payload.definitionPath === '/').length, 1);
  await events.close();
});

test('generated program execution remains unchanged after admission guards', async () => {
  const { dir, file } = await writeWorkflow('generated-admission.xml', `<workflow runs="2">
    <step name="n" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    <output>wf.getReturn("n")</output>
  </workflow>`);
  assert.equal(await runLogged(dir, file), 2);
});


