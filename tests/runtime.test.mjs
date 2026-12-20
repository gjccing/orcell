import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { validateOutput } from '../dist/runtime/output.js';
import { ExecutorError } from '../dist/runtime/errors.js';
import { invokeStep } from '../dist/runtime/invoke.js';
import { EventPublisher } from '../dist/events/publisher.js';

function step(overrides = {}) {
  return {
    type: 'step',
    identity: { path: '/work', scopes: [], name: 'work', index: 0 },
    name: 'work',
    executor: 'fake',
    content: 'unused',
    config: { executor: 'code' },
    static: false,
    ...overrides,
  };
}

function events() {
  const publisher = new EventPublisher('runtime-test');
  const collected = [];
  publisher.subscribe((event) => { collected.push(event); });
  publisher.events = collected;
  return publisher;
}

test('executor registry registers and resolves executors', () => {
  const registry = new ExecutorRegistry();
  const executor = { kind: 'fake', validate() {}, execute: async () => ({ value: 1 }) };
  registry.register(executor);
  assert.equal(registry.has('fake'), true);
  assert.equal(registry.resolve('fake'), executor);
  assert.throws(() => registry.register(executor), /already registered/);
  assert.throws(() => registry.resolve('missing'), /not registered/);
});

test('generated programs invoke steps through the runtime without executor branches', async () => {
  const run = await readFile(resolve('src/app.ts'), 'utf8');
  const generator = await readFile(resolve('src/generator/javascript.ts'), 'utf8');
  assert.match(run, /execute/);
  assert.doesNotMatch(run, /schedule\(|runtime\.invokeStep|for \(let index/);
  assert.match(generator, /runtime\.invokeStep/);
  assert.doesNotMatch(generator, /runCodeCell|runLlmCell|executor === ["']code["']|executor === ["']llm["']/);
});

test('executor contract stays independent of a Node.js environment', async () => {
  for (const file of ['src/runtime/executor.ts', 'src/runtime/invoke.ts', 'src/runtime/session.ts']) {
    const source = await readFile(resolve(file), 'utf8');
    assert.doesNotMatch(source, /PreparedEnvironment|loaders\/environment/);
  }
  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'python',
    validate() {},
    async execute(_step, context) {
      assert.equal('environment' in context, false);
      return { value: `py:${context.attempt}` };
    },
  });
  const wf = new WorkflowContext([]);
  const runtime = new Runtime(wf, events(), registry, { evaluate: async () => undefined });
  assert.equal(await runtime.invokeStep(step({ executor: 'python', config: { executor: 'python' } })), 'py:1');
});

test('output validator can be used without an executor', () => {
  validateOutput({ type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }, { ok: true }, 'check');
  assert.throws(
    () => validateOutput({ type: 'string' }, 3, 'check'),
    /Step 'check' output does not match schema/,
  );
});

test('retry policy runs each attempt once', async () => {
  const calls = [];
  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute(_step, context) {
      calls.push(context.attempt);
      if (context.attempt < 3) throw new Error(`fail ${context.attempt}`);
      return { value: 'ok' };
    },
  });
  const wf = new WorkflowContext([]);
  const log = events();
  const value = await invokeStep(step({ retry: { retries: 2 } }), {
    wf,
    events: log,
    registry,
  });
  assert.equal(value, 'ok');
  assert.deepEqual(calls, [1, 2, 3]);
  assert.equal(log.events.filter((event) => event.type === 'retry').length, 2);
});

test('a non-retryable executor error stops without another attempt', async () => {
  const calls = [];
  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute(_step, context) {
      calls.push(context.attempt);
      throw new ExecutorError('Missing API key environment variable: KEY', false);
    },
  });
  await assert.rejects(
    () => invokeStep(step({ retry: { retries: 3 } }), {
      wf: new WorkflowContext([]),
      events: events(),
      registry,
    }),
    /Missing API key/,
  );
  assert.deepEqual(calls, [1]);
});

test('a failed invocation does not commit state', async () => {
  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute() {
      return { value: 3, changes: { n: 9 } };
    },
  });
  const wf = new WorkflowContext([]);
  await assert.rejects(
    () => invokeStep(step({ output: { schema: { type: 'string' } } }), {
      wf,
      events: events(),
      registry,
    }),
    /does not match schema/,
  );
  assert.equal(wf.getState('n'), undefined);
  assert.equal(wf.getReturn('/work'), undefined);

  registry.register({
    kind: 'boom',
    validate() {},
    async execute() {
      throw new Error('executor failed');
    },
  });
  await assert.rejects(
    () => invokeStep(step({ executor: 'boom', identity: { path: '/boom', scopes: [], name: 'boom', index: 0 }, name: 'boom' }), {
      wf,
      events: events(),
      registry,
    }),
    /executor failed/,
  );
  assert.equal(wf.getState('n'), undefined);
});

test('a successful invocation commits state and records the return', async () => {
  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute() {
      return { value: 'done', changes: { n: 4 } };
    },
  });
  const wf = new WorkflowContext([]);
  const runtime = new Runtime(wf, events(), registry, { evaluate: async () => undefined });
  assert.equal(await runtime.invokeStep(step()), 'done');
  assert.equal(wf.getState('n'), 4);
  assert.equal(wf.getReturn('/work'), 'done');
});
