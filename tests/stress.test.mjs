import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventPublisher } from '../dist/events/publisher.js';
import { RunStateProjector } from '../dist/events/projector.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';

function session() {
  const events = new EventPublisher('stress');
  const projector = new RunStateProjector({ history: 'bounded' });
  events.addSink(projector);
  const runtime = new Runtime(
    new WorkflowContext([]),
    events,
    new ExecutorRegistry(),
    { evaluate: async () => 1 },
    undefined,
    projector,
    undefined,
    createTestTriggerRegistry(),
  );
  return { runtime, events, projector };
}

test('10,000 lightweight instances keep retained runtime collections bounded', async () => {
  const { runtime, events, projector } = session();
  await runtime.openRoot();
  await runtime.beginActivation('/', {
    path: '/',
    trigger: { type: 'cli', config: {} },
    runs: 10000,
  });
  let executed = 0;
  while (await runtime.takeInstance('/', false)) {
    executed += 1;
    const more = await runtime.finishInstance('/', { expression: '1', scopes: [] });
    assert.equal(runtime.lifecycle.retainedInstanceCount() <= 1, true);
    assert.equal(runtime.pendingOutputCount(), 0);
    assert.equal(runtime.evaluatedOutputCount(), 0);
    if (!more) break;
  }
  assert.equal(executed, 10000);
  assert.equal(runtime.lifecycle.retainedInstanceCount(), 0);
  assert.equal(runtime.scheduler.get('/')?.runsUsed, 10000);
  await runtime.finishContainers('succeeded');
  await events.flush();
  const snapshot = projector.snapshot();
  assert.equal(snapshot.history.instances.started, 10000);
  assert.equal(snapshot.history.truncated, true);
  assert.equal(snapshot.history.retained.instances <= 64, true);
  assert.equal(runtime.getRunSnapshot().history.retained.instances <= 64, true);
  assert.equal(runtime.scheduler.activationCount(), 0);
  assert.equal(runtime.scheduler.activeSubscriptionCount(), 0);
  assert.equal(runtime.scheduler.activeTimerCount(), 0);
  assert.equal(runtime.pendingOutputCount(), 0);
  await events.close();
});

test('repeated nested activation, isolation, output, bind, and re-entry stay bounded', async () => {
  const { runtime, events, projector } = session();
  await runtime.openRoot();
  await runtime.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 50 });
  for (let index = 0; index < 50; index += 1) {
    assert.equal(await runtime.takeInstance('/', false), true);
    await runtime.enterContainer('/box', false);
    await runtime.beginActivation('/box', {
      path: '/box',
      trigger: { type: 'immediate', config: {} },
      runs: 2,
      isolated: true,
    });
    assert.equal(await runtime.takeInstance('/box', true), true);
    runtime.sealIsolation('/box');
    assert.equal(await runtime.finishInstance('/box', { expression: '1', scopes: ['box'] }, true), true);
    assert.equal(await runtime.takeInstance('/box', true), true);
    runtime.sealIsolation('/box');
    assert.equal(await runtime.finishInstance('/box', { expression: '1', scopes: ['box'] }, true), false);
    await runtime.leaveContainer('/box');
    assert.equal(runtime.lifecycle.retainedChildCount(), 0);
    assert.equal(runtime.wf.triggerDepth(), 1);
    const more = await runtime.finishInstance('/');
    if (!more) break;
  }
  await runtime.finishContainers('succeeded');
  assert.equal(runtime.lifecycle.retainedInstanceCount(), 0);
  assert.equal(runtime.lifecycle.retainedChildCount(), 0);
  assert.equal(runtime.pendingOutputCount(), 0);
  assert.equal(runtime.scheduler.activationCount(), 0);
  assert.equal(runtime.wf.triggerDepth(), 0);
  await events.flush();
  assert.equal(projector.retainedCounts().executions <= 65, true);
  await events.close();
});
