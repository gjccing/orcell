import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorkflow } from '../dist/app.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';

function hangRegistry(options = {}) {
  const registry = createTestTriggerRegistry();
  const state = { nextCalls: 0, aborted: 0, stop: 0, dispose: 0, started: 0 };
  registry.register({
    type: 'hang-once',
    continuous: true,
    validateConfig() {},
    async open() {
      let first = true;
      return {
        async next(signal) {
          state.nextCalls += 1;
          if (first) {
            first = false;
            return { id: 'e1', type: 'hang-once', timestamp: 't', payload: 1 };
          }
          if (options.failSecond) throw new Error('provider boom');
          return await new Promise((resolve, reject) => {
            const onAbort = () => {
              state.aborted += 1;
              reject(signal.reason ?? new Error('aborted'));
            };
            if (signal?.aborted) return onAbort();
            signal?.addEventListener('abort', onAbort, { once: true });
            options.onPending?.();
          });
        },
        async stop() { state.stop += 1; },
        async dispose() { state.dispose += 1; },
      };
    },
  });
  return { registry, state };
}

async function writeWorkflow(xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-admit-'));
  const file = join(dir, 'workflow.xml');
  await writeFile(file, xml);
  return file;
}

async function withTimeout(promise, ms = 2500) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('execution did not settle')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('exit scope aborts a pending provider wait and drains the active instance', async () => {
  const { registry, state } = hangRegistry();
  const file = await writeWorkflow(`<workflow trigger="hang-once" runs="unlimited" concurrency="2">
    <step name="work" executor="code">export default (wf) => wf.trigger().payload</step>
    <exit>true</exit>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  const events = [];
  const result = await withTimeout(runWorkflow(file, [], {
    triggers: registry,
    maxWorkers: 2,
    subscribe: (event) => events.push(event),
  }));
  assert.equal(result, 1);
  assert.equal(state.nextCalls, 2);
  assert.equal(state.aborted >= 1, true);
  assert.equal(state.stop, 1);
  assert.equal(state.dispose, 1);
  const ends = events.filter((event) => event.type === 'container-instance-end' && event.payload.definitionPath === '/');
  assert.equal(ends.length, 1);
  assert.equal(ends[0].payload.outcome, 'succeeded');
  const activation = events.filter((event) => event.type === 'container-activation-end' && event.payload.definitionPath === '/');
  assert.equal(activation.at(-1)?.payload.outcome, 'succeeded');
});

test('exit all aborts a pending provider wait', async () => {
  const { registry, state } = hangRegistry();
  const file = await writeWorkflow(`<workflow trigger="hang-once" runs="unlimited" concurrency="2">
    <step name="work" executor="code">export default (wf) => wf.trigger().payload</step>
    <exit stop="all">true</exit>
  </workflow>`);
  await withTimeout(runWorkflow(file, [], { triggers: registry, maxWorkers: 2 }));
  assert.equal(state.aborted >= 1, true);
  assert.equal(state.dispose, 1);
});

test('provider failure during a pending wait still fails the activation', async () => {
  const { registry, state } = hangRegistry({ failSecond: true });
  const file = await writeWorkflow(`<workflow trigger="hang-once" runs="unlimited" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return wf.trigger().payload;
    }]]></step>
  </workflow>`);
  const ends = [];
  await assert.rejects(
    () => withTimeout(runWorkflow(file, [], {
      triggers: registry,
      maxWorkers: 2,
      subscribe: (event) => {
        if (event.type === 'container-instance-end') ends.push(event.payload.outcome);
      },
    })),
    /provider boom/,
  );
  assert.equal(state.nextCalls >= 2, true);
  assert.equal(ends.length >= 1, true);
  assert.equal(state.dispose, 1);
});

test('external cancellation aborts a pending provider wait', async () => {
  const controller = new AbortController();
  const { registry, state } = hangRegistry({
    onPending: () => controller.abort(),
  });
  const file = await writeWorkflow(`<workflow trigger="hang-once" runs="unlimited" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return wf.trigger().payload;
    }]]></step>
  </workflow>`);
  await assert.rejects(
    () => withTimeout(runWorkflow(file, [], { triggers: registry, maxWorkers: 2, signal: controller.signal })),
    /cancel/i,
  );
  assert.equal(state.aborted >= 1, true);
  assert.equal(state.dispose, 1);
});

test('lifetime expiry aborts a pending provider wait and drains', async () => {
  const { registry, state } = hangRegistry();
  const file = await writeWorkflow(`<workflow trigger="hang-once" runs="unlimited" concurrency="2" lifetime="40">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return wf.trigger().payload;
    }]]></step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  const result = await withTimeout(runWorkflow(file, [], { triggers: registry, maxWorkers: 2 }), 3000);
  assert.equal(result, 1);
  assert.equal(state.aborted >= 1, true);
  assert.equal(state.dispose, 1);
});

test('runtime admission failure waits for the active instance cleanup', async () => {
  const registry = createTestTriggerRegistry();
  let calls = 0;
  let finished = 0;
  registry.register({
    type: 'fail-second',
    continuous: true,
    validateConfig() {},
    async open() {
      return {
        async next() {
          calls += 1;
          if (calls === 1) return { id: 'e1', type: 'fail-second', timestamp: 't', payload: 1 };
          throw new Error('provider boom');
        },
        async stop() {},
        async dispose() {},
      };
    },
  });
  const events = new EventPublisher('admit-fail');
  const runtime = new Runtime(
    new WorkflowContext([]),
    events,
    new ExecutorRegistry(),
    { evaluate: async () => 1 },
    undefined,
    undefined,
    undefined,
    registry,
  );
  await runtime.openRoot();
  await runtime.beginActivation('/', {
    path: '/',
    trigger: { type: 'fail-second', config: {} },
    runs: 'unlimited',
    concurrency: 2,
  });
  await assert.rejects(
    () => runtime.runInstances('/', false, async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      finished += 1;
    }),
    /provider boom/,
  );
  assert.equal(finished, 1);
  assert.equal(runtime.scheduler.inspectRetention().leases, 0);
  await runtime.finishContainers('failed');
  assert.equal(runtime.scheduler.inspectRetention().subscriptions, 0);
  await events.close();
});
