import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventPublisher } from '../dist/events/publisher.js';
import { JsonlEventSink } from '../dist/events/jsonl.js';
import { DEFAULT_LIVE_HISTORY_LIMIT, RunStateProjector } from '../dist/events/projector.js';
import { replayRunEvents } from '../dist/events/replay.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';
import { buildWorkflowFile, executeBuiltProgram } from '../dist/app.js';

function envelope(type, payload, extra = {}) {
  return {
    schemaVersion: '1',
    runId: 'proj',
    type,
    sequence: extra.sequence ?? 1,
    timestamp: extra.timestamp ?? '2026-01-01T00:00:00.000Z',
    payload,
    ...extra,
  };
}

test('bounded projector retains a history limit and aggregate counters', () => {
  const projector = new RunStateProjector({ history: { mode: 'bounded', limit: 8 } });
  projector.apply(envelope('container-execution-start', { definitionPath: '/', containerExecutionId: 'exec' }));
  for (let index = 0; index < 40; index += 1) {
    projector.apply(envelope('container-instance-start', {
      definitionPath: '/',
      containerExecutionId: 'exec',
      containerInstanceId: `i${index}`,
    }));
    projector.apply(envelope('container-instance-end', {
      definitionPath: '/',
      containerExecutionId: 'exec',
      containerInstanceId: `i${index}`,
      outcome: index % 5 === 0 ? 'failed' : 'succeeded',
      duration: 1,
    }));
  }
  const snapshot = projector.snapshot();
  assert.equal(snapshot.history.mode, 'bounded');
  assert.equal(snapshot.history.limit, 8);
  assert.equal(snapshot.history.truncated, true);
  assert.equal(snapshot.history.instances.started, 40);
  assert.equal(snapshot.history.instances.succeeded, 32);
  assert.equal(snapshot.history.instances.failed, 8);
  assert.equal(snapshot.containers[0].instances.length, 8);
  assert.equal(projector.retainedCounts().instances, 8);
  assert.equal(snapshot.containers[0].instances.at(-1).instanceId, 'i39');
});

test('active projector records are not pruned', () => {
  const projector = new RunStateProjector({ history: { mode: 'bounded', limit: 4 } });
  projector.apply(envelope('container-execution-start', { definitionPath: '/', containerExecutionId: 'exec' }));
  for (let index = 0; index < 10; index += 1) {
    projector.apply(envelope('container-instance-start', {
      definitionPath: '/',
      containerExecutionId: 'exec',
      containerInstanceId: `done${index}`,
    }));
    projector.apply(envelope('container-instance-end', {
      definitionPath: '/',
      containerExecutionId: 'exec',
      containerInstanceId: `done${index}`,
      outcome: 'succeeded',
      duration: 1,
    }));
  }
  projector.apply(envelope('container-instance-start', {
    definitionPath: '/',
    containerExecutionId: 'exec',
    containerInstanceId: 'live',
  }));
  projector.apply(envelope('cell-start', { kind: 'code', scope: '/', name: 'work', cell: 'work' }, { nodeId: '/work', visitId: 'open' }));
  const snapshot = projector.snapshot();
  assert.equal(snapshot.containers[0].instances.some((instance) => instance.instanceId === 'live' && instance.status === 'running'), true);
  assert.equal(snapshot.containers[0].status, 'running');
  assert.equal(snapshot.nodes[0].visits.some((visit) => visit.visitId === 'open' && visit.status === 'running'), true);
  assert.equal(projector.retainedCounts().instances, 5);
});

test('completed node visits and attempts stay within the history limit', () => {
  const projector = new RunStateProjector({ history: { mode: 'bounded', limit: 5 } });
  for (let index = 0; index < 30; index += 1) {
    projector.apply(envelope('cell-start', { kind: 'code', scope: '/', name: 'work', cell: 'work' }, { nodeId: '/work', visitId: `v${index}` }));
    for (let attempt = 1; attempt <= 7; attempt += 1) {
      projector.apply(envelope('attempt-start', { cell: 'work', attempt }, { nodeId: '/work', visitId: `v${index}`, attemptId: `v${index}-a${attempt}` }));
      projector.apply(envelope('attempt-end', { cell: 'work', attempt, status: attempt === 7 ? 'succeeded' : 'failed' }, { nodeId: '/work', visitId: `v${index}`, attemptId: `v${index}-a${attempt}` }));
    }
    projector.apply(envelope('cell-end', { kind: 'code', scope: '/', name: 'work', cell: 'work', status: 'succeeded', duration: 1 }, { nodeId: '/work', visitId: `v${index}` }));
  }
  const node = projector.nodeStatus('/work');
  assert.equal(node.visitCount, 30);
  assert.equal(node.visits.length, 5);
  assert.equal(node.visits.every((visit) => visit.attempts.length <= 5), true);
  assert.equal(projector.snapshot().history.visits.started, 30);
  assert.equal(projector.snapshot().history.truncated, true);
  assert.equal(projector.retainedCounts().visits, 5);
});

test('explicit full history mode and JSONL replay keep every completed record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-proj-'));
  const path = join(dir, 'run.log');
  const publisher = new EventPublisher('full-history');
  const live = new RunStateProjector({ history: 'bounded' });
  const full = new RunStateProjector({ history: 'full' });
  const jsonl = new JsonlEventSink(path);
  publisher.addSink(live);
  publisher.addSink(full);
  publisher.addSink(jsonl);
  await publisher.publish({
    type: 'run-start',
    payload: { workflow: 'x', cells: 1, environment: { lang: 'javascript', version: null, runtime: 'node@22.0.0', hash: 'h' } },
  });
  await publisher.publish({
    type: 'container-execution-start',
    payload: { definitionPath: '/', containerExecutionId: 'exec' },
  });
  for (let index = 0; index < 80; index += 1) {
    await publisher.publish({
      type: 'container-instance-start',
      payload: { definitionPath: '/', containerExecutionId: 'exec', containerInstanceId: `i${index}` },
    });
    await publisher.publish({
      type: 'container-return',
      payload: { definitionPath: '/', containerExecutionId: 'exec', containerInstanceId: `i${index}`, value: index },
    });
    await publisher.publish({
      type: 'container-instance-end',
      payload: { definitionPath: '/', containerExecutionId: 'exec', containerInstanceId: `i${index}`, outcome: 'succeeded', duration: 1 },
    });
  }
  await publisher.publish({
    type: 'container-execution-end',
    payload: { definitionPath: '/', containerExecutionId: 'exec', outcome: 'succeeded', duration: 1 },
  });
  await publisher.publish({ type: 'run-end', payload: { status: 'succeeded', result: 79 } });
  await publisher.close();
  const replayed = await replayRunEvents(path);
  assert.equal(live.snapshot().history.truncated, true);
  assert.equal(live.retainedCounts().instances, DEFAULT_LIVE_HISTORY_LIMIT);
  assert.equal(full.snapshot().history.mode, 'full');
  assert.equal(full.snapshot().history.truncated, false);
  assert.equal(full.retainedCounts().instances, 80);
  assert.equal(replayed.history.mode, 'full');
  assert.equal(replayed.containers[0].instances.length, 80);
  assert.equal(replayed.history.instances.started, 80);
  assert.equal(live.snapshot().history.lastSuccessfulOutput.value, 79);
  assert.equal(replayed.history.lastSuccessfulOutput.value, 79);
});

async function runInstances(count) {
  const events = new EventPublisher(`runtime-${count}`);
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
  await runtime.openRoot();
  await runtime.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: count });
  let executed = 0;
  while (await runtime.takeInstance('/', false)) {
    executed += 1;
    const more = await runtime.finishInstance('/', { expression: '1', scopes: [] });
    if (!more) break;
  }
  const lastOutput = runtime.lastOutput('/');
  await runtime.finishContainers('succeeded');
  await events.flush();
  const snapshot = projector.snapshot();
  const result = {
    executed,
    runtimeRetainedInstances: runtime.lifecycle.retainedInstanceCount(),
    projectorRetainedInstances: projector.retainedCounts().instances,
    projectorRetainedVisits: projector.retainedCounts().visits,
    projectorRetainedAttempts: projector.retainedCounts().attempts,
    retainedContainerExecutions: projector.retainedCounts().executions,
    pendingOutputs: runtime.pendingOutputCount(),
    activeTimers: runtime.scheduler.activeTimerCount(),
    activeSubscriptions: runtime.scheduler.activeSubscriptionCount(),
    snapshotSize: JSON.stringify(snapshot).length,
    truncated: snapshot.history.truncated,
    started: snapshot.history.instances.started,
    lastOutput,
    lastSuccessful: snapshot.history.lastSuccessfulOutput?.value,
  };
  await events.close();
  return result;
}

test('production runtime projector stays bounded at 100, 1000, and 10000 instances', async () => {
  for (const count of [100, 1000, 10000]) {
    const result = await runInstances(count);
    assert.equal(result.executed, count);
    assert.equal(result.runtimeRetainedInstances, 0);
    assert.equal(result.started, count);
    assert.equal(result.projectorRetainedInstances <= DEFAULT_LIVE_HISTORY_LIMIT, true);
    assert.equal(result.pendingOutputs, 0);
    assert.equal(result.activeTimers, 0);
    assert.equal(result.activeSubscriptions, 0);
    assert.equal(result.lastOutput, 1);
    assert.equal(result.lastSuccessful, 1);
    if (count > DEFAULT_LIVE_HISTORY_LIMIT) assert.equal(result.truncated, true);
  }
});

test('10,000 completed node visits keep retained projector visits bounded', () => {
  const projector = new RunStateProjector({ history: 'bounded' });
  for (let index = 0; index < 10000; index += 1) {
    projector.apply(envelope('cell-start', { kind: 'code', scope: '/', name: 'n', cell: 'n' }, { nodeId: '/n', visitId: `v${index}` }));
    projector.apply(envelope('cell-end', { kind: 'code', scope: '/', name: 'n', cell: 'n', status: 'succeeded', duration: 1 }, { nodeId: '/n', visitId: `v${index}` }));
  }
  const snapshot = projector.snapshot();
  assert.equal(snapshot.nodes[0].visitCount, 10000);
  assert.equal(snapshot.history.visits.started, 10000);
  assert.equal(snapshot.history.visits.succeeded, 10000);
  assert.equal(projector.retainedCounts().visits, DEFAULT_LIVE_HISTORY_LIMIT);
  assert.equal(snapshot.history.truncated, true);
});

test('nested container re-entry and isolated instances keep live history bounded', async () => {
  const events = new EventPublisher('reentry');
  const projector = new RunStateProjector({ history: { mode: 'bounded', limit: 8 } });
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
  await runtime.openRoot();
  await runtime.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 20 });
  for (let index = 0; index < 20; index += 1) {
    assert.equal(await runtime.takeInstance('/', false), true);
    await runtime.enterContainer('/box', false);
    await runtime.beginActivation('/box', {
      path: '/box',
      trigger: { type: 'immediate', config: {} },
      runs: 1,
      isolated: true,
    });
    assert.equal(await runtime.takeInstance('/box', true), true);
    runtime.sealIsolation('/box');
    assert.equal(await runtime.finishInstance('/box', { expression: '1', scopes: ['box'] }, true), false);
    await runtime.leaveContainer('/box');
    const more = await runtime.finishInstance('/');
    if (!more) break;
  }
  await runtime.finishContainers('succeeded');
  await events.flush();
  const snapshot = projector.snapshot();
  assert.equal(snapshot.history.executions.started >= 21, true);
  assert.equal(projector.retainedCounts().executions <= 9, true);
  assert.equal(snapshot.history.truncated, true);
  await events.close();
});

test('production bootstrap keeps a bounded live snapshot and full JSONL replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-boot-'));
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow>
    <step name="n" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    <goto target="n"><![CDATA[wf.getReturn("n") < 3]]></goto>
    <output>wf.getReturn("n")</output>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const logPath = join(dir, '.workflow', 'run.log');
  await mkdir(join(dir, '.workflow'), { recursive: true });
  let live;
  const result = await executeBuiltProgram(product, [], {
    logPath,
    onReady(handle) { live = handle; },
  });
  assert.equal(result, 3);
  const snapshot = live.getRunSnapshot();
  assert.equal(snapshot.history.mode, 'bounded');
  assert.equal(snapshot.status, 'succeeded');
  const replayed = await replayRunEvents(logPath);
  assert.equal(replayed.history.mode, 'full');
  assert.equal(replayed.nodes.find((node) => node.nodeId === '/n').visitCount, 3);
  assert.equal(replayed.history.lastSuccessfulOutput.value, 3);
});
