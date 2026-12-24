import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventPublisher } from '../dist/events/publisher.js';
import { RunStateProjector } from '../dist/events/projector.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';
import { runWorkflow } from '../dist/app.js';

function session() {
  const events = new EventPublisher('concurrent-stress');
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

function retention(runtime, projector) {
  return {
    scheduler: runtime.scheduler.inspectRetention(),
    pendingOutputs: runtime.pendingOutputCount(),
    evaluatedOutputs: runtime.evaluatedOutputCount(),
    instances: runtime.lifecycle.retainedInstanceCount(),
    children: runtime.lifecycle.retainedChildCount(),
    branches: runtime.inspectBranches(),
    projector: projector.snapshot().history.retained,
    snapshotBytes: JSON.stringify(projector.snapshot()).length,
  };
}

function overlapGate(limit, total) {
  let waiting = [];
  let finished = 0;
  let peak = 0;
  let active = 0;
  return {
    get peak() { return peak; },
    get active() { return active; },
    async enter() {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => {
        waiting.push(resolve);
        const remaining = total - finished;
        if (waiting.length >= limit || waiting.length >= remaining) {
          const batch = waiting;
          waiting = [];
          for (const release of batch) release();
        }
      });
    },
    leave() {
      active -= 1;
      finished += 1;
    },
  };
}

async function runRootConcurrent(runs, concurrency, mode) {
  const { runtime, events, projector } = session();
  await runtime.openRoot();
  await runtime.beginActivation('/', {
    path: '/',
    trigger: { type: 'immediate', config: {} },
    runs,
    concurrency,
  });
  const gate = overlapGate(concurrency, runs);
  let completed = 0;
  let peakBranches = 0;
  let during;
  await runtime.runInstances('/', false, async () => {
    await gate.enter();
    if (!during) during = retention(runtime, projector);
    if (mode === 'parallel-all' || mode === 'parallel-race') {
      await runtime.runParallel('/', mode === 'parallel-all' ? 'all' : 'race', [
        { id: 'left', run: async () => { await Promise.resolve(); } },
        { id: 'right', run: async () => { await Promise.resolve(); } },
      ]);
      peakBranches = Math.max(peakBranches, runtime.inspectBranches().peak);
    }
    gate.leave();
    completed += 1;
  });
  const live = retention(runtime, projector);
  await runtime.finishContainers('succeeded');
  const after = retention(runtime, projector);
  const stats = {
    runs,
    concurrency,
    mode,
    completed,
    peak: gate.peak,
    schedulerPeak: runtime.scheduler.peakActiveInstances,
    peakBranches,
    queueHighWater: runtime.scheduler.queueHighWater,
    during,
    live,
    after,
  };
  console.log('concurrent-stress', JSON.stringify(stats));
  assert.equal(completed, runs);
  assert.equal(gate.peak > 1, true);
  assert.equal(gate.peak <= concurrency, true);
  assert.equal(runtime.scheduler.peakActiveInstances <= concurrency, true);
  assert.equal(after.scheduler.activeActivations, 0);
  assert.equal(after.scheduler.retainedActivations, 0);
  assert.equal(after.scheduler.summaries <= 1, true);
  assert.equal(after.scheduler.leases, 0);
  assert.equal(after.scheduler.subscriptions, 0);
  assert.equal(after.instances, 0);
  assert.equal(after.pendingOutputs, 0);
  assert.equal(after.projector.instances <= 64, true);
  await events.close();
  return stats;
}

for (const concurrency of [2, 4, 8]) {
  test(`10,000 concurrent instances stay bounded at concurrency ${concurrency}`, async () => {
    await runRootConcurrent(10000, concurrency, 'sequential');
  });
}

test('1,000 concurrent instances each join all stay bounded', async () => {
  await runRootConcurrent(1000, 4, 'parallel-all');
});

test('1,000 concurrent instances each join race stay bounded', async () => {
  await runRootConcurrent(1000, 4, 'parallel-race');
});

async function runNested(mode) {
  const { runtime, events, projector } = session();
  await runtime.openRoot();
  await runtime.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 1 });
  await runtime.takeInstance('/', false);
  const gate = overlapGate(4, 1000);
  let completed = 0;
  let peakBranches = 0;
  let during;
  const activations = 250;
  for (let index = 0; index < activations; index += 1) {
    await runtime.enterContainer('/box', false);
    await runtime.beginActivation('/box', {
      path: '/box',
      trigger: { type: 'immediate', config: {} },
      runs: 4,
      concurrency: 4,
    });
    await runtime.runInstances('/box', false, async () => {
      await gate.enter();
      if (!during) during = retention(runtime, projector);
      if (mode === 'nested-parallel') {
        await runtime.runParallel('/box', 'all', [
          { id: 'left', run: async () => { await Promise.resolve(); } },
          { id: 'right', run: async () => { await Promise.resolve(); } },
        ]);
        peakBranches = Math.max(peakBranches, runtime.inspectBranches().peak);
      }
      gate.leave();
      completed += 1;
    });
    await runtime.leaveContainer('/box');
    const mid = retention(runtime, projector);
    assert.equal(mid.scheduler.retainedActivations, 0);
    assert.equal(mid.scheduler.summaries <= 2, true);
  }
  await runtime.finishInstance('/');
  await runtime.finishContainers('succeeded');
  const after = retention(runtime, projector);
  console.log('nested-stress', JSON.stringify({
    mode,
    completed,
    peak: gate.peak,
    schedulerPeak: runtime.scheduler.peakActiveInstances,
    peakBranches,
    during,
    after,
  }));
  assert.equal(completed, 1000);
  assert.equal(gate.peak > 1, true);
  assert.equal(gate.peak <= 4, true);
  assert.equal(after.scheduler.activeActivations, 0);
  assert.equal(after.scheduler.retainedActivations, 0);
  assert.equal(after.instances, 0);
  assert.equal(after.children, 0);
  await events.close();
}

test('1,000 nested concurrent instances stay bounded', async () => {
  await runNested('nested-concurrent');
});

test('1,000 nested parallel instances stay bounded', async () => {
  await runNested('nested-parallel');
});

test('generated program concurrent stress overlaps within worker and run bounds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-e2e-stress-'));
  const file = join(dir, 'stress.xml');
  const log = join(dir, 'active.log');
  await writeFile(file, `<workflow trigger="finite" trigger-config='${JSON.stringify({ events: Array.from({ length: 64 }, (_, index) => index + 1) })}' runs="64" concurrency="4">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      const fs = process.getBuiltinModule("fs");
      fs.appendFileSync(${JSON.stringify(log)}, "+\\n");
      await new Promise((resolve) => setTimeout(resolve, 20));
      fs.appendFileSync(${JSON.stringify(log)}, "-\\n");
      return wf.trigger().payload;
    }]]></step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  let starts = 0;
  let ends = 0;
  let eventsConsumed = 0;
  const liveWorkers = new Set();
  let peakWorkers = 0;
  const result = await runWorkflow(file, [], {
    triggers: createTestTriggerRegistry(),
    maxWorkers: 2,
    subscribe: (event) => {
      if (event.type === 'container-instance-start' && event.payload.definitionPath === '/') starts += 1;
      if (event.type === 'container-instance-end' && event.payload.definitionPath === '/') ends += 1;
      if (event.type === 'trigger-event' && event.payload.definitionPath === '/') eventsConsumed += 1;
      if (event.type === 'worker-ready' && event.workerId) {
        liveWorkers.add(event.workerId);
        peakWorkers = Math.max(peakWorkers, liveWorkers.size);
      }
      if ((event.type === 'worker-closed' || event.type === 'worker-terminated') && event.workerId) {
        liveWorkers.delete(event.workerId);
      }
    },
  });
  assert.equal(result, 64);
  assert.equal(starts, 64);
  assert.equal(ends, 64);
  assert.equal(eventsConsumed, 64);
  let active = 0;
  let peak = 0;
  for (const line of (await readFile(log, 'utf8')).trim().split('\n')) {
    if (line === '+') {
      active += 1;
      peak = Math.max(peak, active);
    } else active -= 1;
  }
  console.log('generated-stress', JSON.stringify({ peak, peakWorkers, starts, ends, eventsConsumed, maxWorkers: 2 }));
  assert.equal(peak > 1, true);
  assert.equal(peak <= 4, true);
  assert.equal(peakWorkers <= 2, true);
  assert.equal(liveWorkers.size, 0);
});
