import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventPublisher } from '../dist/events/publisher.js';
import { RunStateProjector } from '../dist/events/projector.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';

function session(evaluate = async () => 1) {
  const events = new EventPublisher('retention');
  const projector = new RunStateProjector({ history: 'bounded' });
  events.addSink(projector);
  const runtime = new Runtime(
    new WorkflowContext([]),
    events,
    new ExecutorRegistry(),
    { evaluate },
    undefined,
    projector,
    undefined,
    createTestTriggerRegistry(),
  );
  return { runtime, events, projector };
}

function retention(runtime) {
  const scheduler = runtime.scheduler.inspectRetention();
  return {
    scheduler,
    pendingOutputs: runtime.pendingOutputCount(),
    evaluatedOutputs: runtime.evaluatedOutputCount(),
    instances: runtime.lifecycle.retainedInstanceCount(),
    children: runtime.lifecycle.retainedChildCount(),
    triggerDepth: runtime.wf.triggerDepth(),
  };
}

async function reenter(runtime, count, options = {}) {
  for (let index = 0; index < count; index += 1) {
    await runtime.enterContainer('/box', false);
    await runtime.beginActivation('/box', {
      path: '/box',
      trigger: { type: 'immediate', config: {} },
      runs: 1,
      isolated: Boolean(options.isolated),
    });
    assert.equal(await runtime.takeInstance('/box', Boolean(options.isolated)), true);
    if (options.isolated) runtime.sealIsolation('/box');
    if (options.fail) {
      await assert.rejects(() => runtime.finishInstance('/box', { expression: 'missing', scopes: ['box'] }, Boolean(options.isolated)));
    } else {
      await runtime.finishInstance('/box', { expression: '1', scopes: ['box'] }, Boolean(options.isolated));
    }
    await runtime.leaveContainer('/box');
  }
}

for (const count of [100, 1000, 10000]) {
  test(`same scope re-entry stays bounded after ${count} activations`, async () => {
    const { runtime, events } = session();
    await runtime.openRoot();
    await runtime.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 1 });
    await runtime.takeInstance('/', false);
    await reenter(runtime, count);
    const during = retention(runtime);
    assert.equal(during.scheduler.activeActivations, 1);
    assert.equal(during.scheduler.retainedActivations, 0);
    assert.equal(during.scheduler.summaries <= 2, true);
    assert.equal(during.scheduler.leases, 1);
    assert.equal(during.pendingOutputs, 0);
    assert.equal(during.evaluatedOutputs, 0);
    assert.equal(during.children, 0);
    await runtime.finishInstance('/');
    await runtime.finishContainers('succeeded');
    const after = retention(runtime);
    assert.equal(after.scheduler.activeActivations, 0);
    assert.equal(after.scheduler.retainedActivations, 0);
    assert.equal(after.scheduler.summaries <= 2, true);
    assert.equal(after.scheduler.leases, 0);
    assert.equal(after.scheduler.slotWaiters, 0);
    assert.equal(after.scheduler.pendingAdmissions, 0);
    assert.equal(after.scheduler.subscriptions, 0);
    assert.equal(after.scheduler.timers, 0);
    assert.equal(after.instances, 0);
    assert.equal(after.children, 0);
    assert.equal(runtime.scheduler.get('/box')?.runsUsed, 1);
    await events.close();
  });
}

test('failed, isolated, and cancelled nested activations release full execution objects', async () => {
  const { runtime, events } = session(async (expression) => {
    if (expression === 'missing') throw new Error('missing output');
    return 1;
  });
  await runtime.openRoot();
  await runtime.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 1 });
  await runtime.takeInstance('/', false);
  await reenter(runtime, 20, { isolated: true });
  await reenter(runtime, 20, { fail: true });
  const snapshot = retention(runtime);
  assert.equal(snapshot.scheduler.retainedActivations, 0);
  assert.equal(snapshot.scheduler.summaries <= 2, true);
  assert.equal(snapshot.scheduler.activeActivations, 1);
  await runtime.finishInstance('/');
  await runtime.finishContainers('succeeded');
  assert.equal(runtime.scheduler.inspectRetention().retainedActivations, 0);
  assert.equal(runtime.scheduler.inspectRetention().summaries <= 2, true);
  await events.close();
});

test('concurrent close shares one cleanup result and keeps a bounded summary', async () => {
  const { runtime, events } = session();
  await runtime.openRoot();
  await runtime.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 1 });
  await runtime.takeInstance('/', false);
  const executionId = runtime.lifecycle.current.executionId;
  const first = runtime.scheduler.close('/', { outcome: 'succeeded', reason: 'natural' }, executionId);
  const second = runtime.scheduler.close('/', { outcome: 'succeeded', reason: 'natural' }, executionId);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(runtime.scheduler.inspectRetention().retainedActivations, 0);
  assert.equal(runtime.scheduler.getByExecution(executionId)?.outcome, 'succeeded');
  assert.equal(runtime.scheduler.get('/')?.subscription, undefined);
  await runtime.finishContainers('succeeded');
  await events.close();
});
