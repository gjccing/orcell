import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventPublisher } from '../dist/events/publisher.js';
import { parseEventLog, projectEvents, replayRunEvents } from '../dist/events/replay.js';
import { ContainerExecution, ContainerLifecycle } from '../dist/runtime/container-execution.js';
import { ResourceBag } from '../dist/runtime/resources.js';
import { assertTransition } from '../dist/runtime/lifecycle-state.js';
import { buildWorkflowFile, executeBuiltProgram } from '../dist/app.js';
import { WorkerManager } from '../dist/workers/manager.js';

const cli = resolve('dist/cli.js');

function observed(snapshot) {
  const { history, ...rest } = snapshot;
  return rest;
}

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-life-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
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

async function startInstance(execution) {
  if (!execution.currentInstance || execution.currentInstance.state === 'closed') {
    await execution.startInstance();
  }
  return execution.currentInstance;
}

function pairs(events, startType, endType, idKey) {
  const starts = events.filter((event) => event.type === startType);
  const ends = events.filter((event) => event.type === endType);
  assert.equal(starts.length, ends.length);
  for (const start of starts) {
    const matches = ends.filter((event) => event.payload[idKey] === start.payload[idKey]);
    assert.equal(matches.length, 1);
    assert.ok(events.indexOf(start) < events.indexOf(matches[0]));
  }
}

test('root and nested containers complete with paired lifecycle events', async () => {
  const { dir, file } = await writeWorkflow('nested.xml', `<workflow>
    <step name="top" executor="code">export default () => 1</step>
    <scope name="outer">
      <step name="mid" executor="code">export default () => 2</step>
      <scope name="inner">
        <step name="deep" executor="code">export default () => 3</step>
      </scope>
    </scope>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '3\n');
  const events = await logs(dir);
  pairs(events, 'container-execution-start', 'container-execution-end', 'containerExecutionId');
  pairs(events, 'container-instance-start', 'container-instance-end', 'containerInstanceId');
  const paths = events.filter((event) => event.type === 'container-execution-start').map((event) => event.payload.definitionPath);
  assert.deepEqual(paths, ['/', '/outer', '/outer/inner']);
  const innerStart = events.find((event) => event.type === 'container-execution-start' && event.payload.definitionPath === '/outer/inner');
  const innerEnd = events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/outer/inner');
  const outerStart = events.find((event) => event.type === 'container-execution-start' && event.payload.definitionPath === '/outer');
  const outerEnd = events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/outer');
  const rootStart = events.find((event) => event.type === 'container-execution-start' && event.payload.definitionPath === '/');
  const rootEnd = events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/');
  assert.ok(events.indexOf(rootStart) < events.indexOf(outerStart));
  assert.ok(events.indexOf(outerStart) < events.indexOf(innerStart));
  assert.ok(events.indexOf(innerEnd) < events.indexOf(outerEnd));
  assert.ok(events.indexOf(outerEnd) < events.indexOf(rootEnd));
  assert.equal(innerStart.payload.parentExecutionId, outerStart.payload.containerExecutionId);
  assert.equal(rootEnd.payload.outcome, 'succeeded');
  const replayed = await replayRunEvents(join(dir, '.workflow', (await readdir(join(dir, '.workflow'))).find((name) => name.endsWith('.log'))));
  assert.equal(replayed.containers.length, 3);
  assert.equal(replayed.containers.every((container) => container.status === 'succeeded'), true);
  assert.deepEqual(replayed, projectEvents(events));
});

test('container execution and instance identities stay distinct across reentry and runs', async () => {
  const { dir, file } = await writeWorkflow('reenter.xml', `<workflow>
    <step name="again" executor="code">export default () => 0</step>
    <scope name="box">
      <step name="inc" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    </scope>
    <goto target="/again"><![CDATA[(wf.getReturn("/box/inc") ?? 0) < 2]]></goto>
  </workflow>`);
  const first = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  const second = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, '2\n');
  const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log')).sort();
  const firstEvents = parseEventLog(await readFile(join(dir, '.workflow', names[0]), 'utf8'));
  const secondEvents = parseEventLog(await readFile(join(dir, '.workflow', names[1]), 'utf8'));
  const boxStarts = firstEvents.filter((event) => event.type === 'container-execution-start' && event.payload.definitionPath === '/box');
  assert.equal(boxStarts.length, 2);
  assert.notEqual(boxStarts[0].payload.containerExecutionId, boxStarts[1].payload.containerExecutionId);
  const boxInstances = firstEvents.filter((event) => event.type === 'container-instance-start' && event.payload.definitionPath === '/box');
  assert.notEqual(boxInstances[0].payload.containerInstanceId, boxInstances[1].payload.containerInstanceId);
  assert.notEqual(firstEvents[0].runId, secondEvents[0].runId);
  const firstRoot = firstEvents.find((event) => event.type === 'container-execution-start' && event.payload.definitionPath === '/');
  const secondRoot = secondEvents.find((event) => event.type === 'container-execution-start' && event.payload.definitionPath === '/');
  assert.notEqual(firstRoot.payload.containerExecutionId, secondRoot.payload.containerExecutionId);
  assert.equal(boxStarts[0].payload.definitionPath, '/box');
  assert.notEqual(boxStarts[0].payload.containerExecutionId, '/box');
});

test('lifecycle state rejects illegal transitions and a closed instance cannot restart', async () => {
  assert.throws(() => assertTransition('closed', 'running', 'instance'), /cannot move/);
  assert.throws(() => assertTransition('running', 'created', 'instance'), /cannot move/);
  const events = new EventPublisher('unit-run');
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  const instance = await startInstance(root);
  await lifecycle.finish('succeeded');
  assert.equal(root.state, 'closed');
  assert.equal(instance.state, 'closed');
  assert.equal(root.outcome, 'succeeded');
  await assert.rejects(() => root.startInstance(), /cannot start an instance/);
  assert.throws(() => instance.start(), /cannot restart/);
  const again = await root.close('failed');
  assert.equal(root.outcome, 'succeeded');
  assert.deepEqual(again.failures, []);
  await events.close();
});

test('parent cancellation reaches children and a cancelled parent cannot start a new instance', async () => {
  const events = new EventPublisher('cancel-run');
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  await startInstance(root);
  await lifecycle.enter('/box');
  const child = lifecycle.current;
  await startInstance(child);
  lifecycle.cancel();
  assert.equal(root.signal.aborted, true);
  assert.equal(child.signal.aborted, true);
  assert.equal(child.currentInstance.signal.aborted, true);
  await assert.rejects(() => lifecycle.enter('/box/inner'), /Cancel|running parent|cancelled/i);
  await assert.rejects(() => child.startInstance(), /Cancel|cannot start/i);
  await lifecycle.finish('cancelled');
  assert.equal(child.outcome, 'cancelled');
  assert.equal(root.outcome, 'cancelled');
  await events.close();
});

test('run cancellation does not retry and still closes container lifecycle', async () => {
  const { dir, file } = await writeWorkflow('cancel.xml', `<workflow>
    <scope name="box">
      <step name="hang" executor="code" retry="2"><![CDATA[export default () => new Promise(() => { setInterval(() => {}, 1000); })]]></step>
    </scope>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const seen = [];
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      handle.subscribe((event) => {
        seen.push(event);
        if (event.type === 'container-instance-start' && event.payload.definitionPath === '/box') handle.abort();
      });
    },
  }), /cancel/i);
  const events = seen.length ? seen : await logs(dir);
  assert.equal(events.some((event) => event.type === 'retry'), false);
  const boxEnd = events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box');
  const rootEnd = events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/');
  assert.equal(boxEnd.payload.outcome, 'cancelled');
  assert.equal(rootEnd.payload.outcome, 'cancelled');
});

test('step failure and timeout clean containers, and a successful timeout retry keeps the container running', async () => {
  const failed = await writeWorkflow('fail.xml', `<workflow>
    <scope name="box">
      <step name="boom" executor="code">export default () => { throw new Error("boom") }</step>
    </scope>
  </workflow>`);
  const failRun = spawnSync(process.execPath, [cli, 'exec', failed.file], { encoding: 'utf8', cwd: failed.dir, timeout: 20000 });
  assert.notEqual(failRun.status, 0);
  const failEvents = await logs(failed.dir);
  assert.equal(failEvents.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box').payload.outcome, 'failed');
  assert.equal(failEvents.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'failed');

  const timed = await writeWorkflow('timeout.xml', `<workflow>
    <scope name="box">
      <step name="slow" executor="code" timeout="40">export default () => new Promise(() => { setInterval(() => {}, 1000); })</step>
    </scope>
  </workflow>`);
  const timeoutRun = spawnSync(process.execPath, [cli, 'exec', timed.file], { encoding: 'utf8', cwd: timed.dir, timeout: 20000 });
  assert.notEqual(timeoutRun.status, 0);
  const timeoutEvents = await logs(timed.dir);
  assert.equal(timeoutEvents.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box').payload.outcome, 'timed-out');

  const retried = await writeWorkflow('retry.xml', '<workflow></workflow>');
  const marker = join(retried.dir, 'attempts');
  await writeFile(retried.file, `<workflow>
    <scope name="box">
      <step name="flaky" executor="code" timeout="1500" retry="1"><![CDATA[export default () => {
        const fs = process.getBuiltinModule("fs");
        let n = 0;
        try { n = Number(fs.readFileSync(${JSON.stringify(marker)}, "utf8")); } catch {}
        n += 1;
        fs.writeFileSync(${JSON.stringify(marker)}, String(n));
        if (n === 1) return new Promise(() => { setInterval(() => {}, 1000); });
        return n;
      }]]></step>
    </scope>
  </workflow>`);
  const retryRun = spawnSync(process.execPath, [cli, 'exec', retried.file], { encoding: 'utf8', cwd: retried.dir, timeout: 20000 });
  assert.equal(retryRun.status, 0, retryRun.stderr);
  const retryEvents = await logs(retried.dir);
  const boxEnds = retryEvents.filter((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box');
  assert.equal(boxEnds.length, 1);
  assert.equal(boxEnds[0].payload.outcome, 'succeeded');
});

test('cleanup is idempotent, shares concurrent results, and continues after one resource fails', async () => {
  const closed = [];
  const bag = new ResourceBag();
  bag.own({ name: 'first', close: async () => { closed.push('first'); throw new Error('first failed'); } });
  bag.own({ name: 'second', close: async () => { closed.push('second'); } });
  bag.borrow({ name: 'shared', close: async () => { closed.push('shared'); } });
  const [one, two] = await Promise.all([bag.close(), bag.close()]);
  assert.equal(one, two);
  assert.deepEqual(closed, ['second', 'first']);
  assert.equal(one.failures.length, 1);
  assert.equal(one.failures[0].name, 'first');
  const again = await bag.close();
  assert.equal(again, one);
  assert.deepEqual(closed, ['second', 'first']);
});

test('partial initialization failure still closes created resources', async () => {
  const events = new EventPublisher('partial-run');
  const closed = [];
  const execution = new ContainerExecution(events, { definitionPath: '/' });
  execution.own({ name: 'created', close: async () => { closed.push('created'); } });
  await execution.close('failed', 'init failed');
  assert.deepEqual(closed, ['created']);
  assert.equal(execution.state, 'closed');
  await events.close();
});

test('child containers borrow the run worker and do not close it', async () => {
  const { dir, file } = await writeWorkflow('worker.xml', `<workflow>
    <scope name="box">
      <step name="one" executor="code">export default () => process.pid</step>
    </scope>
    <step name="two" executor="code">export default (wf) => [wf.getReturn("/box/one"), process.pid].join(",")</step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  const [first, second] = run.stdout.trim().split(',');
  assert.equal(first, second);
  const events = await logs(dir);
  const boxEnd = events.findIndex((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box');
  const workerClose = events.findIndex((event) => event.type === 'worker-close' || event.type === 'worker-closed');
  const twoStart = events.findIndex((event) => event.type === 'cell-start' && event.payload.cell === 'two');
  assert.ok(boxEnd < twoStart);
  assert.ok(workerClose === -1 || twoStart < workerClose);
});

test('exit, goto, empty containers, and skipped containers keep existing behavior', async () => {
  const { dir, file } = await writeWorkflow('flow.xml', `<workflow>
    <step name="before" executor="code">export default () => 1</step>
    <goto target="/after-empty">false</goto>
    <scope name="empty"></scope>
    <step name="after-empty" executor="code">export default () => 2</step>
    <goto target="/boxkeep">true</goto>
    <scope name="skipped">
      <step name="nope" executor="code">export default () => { throw new Error("skipped") }</step>
    </scope>
    <step name="boxkeep" executor="code">export default () => "kept-step"</step>
    <scope name="box">
      <input name="label">"kept"</input>
      <step name="inside" executor="code"><![CDATA[export default (wf) => wf.input("label") ?? "missing"]]></step>
      <exit>true</exit>
      <step name="after-exit" executor="code">export default () => { throw new Error("after") }</step>
    </scope>
    <exit stop="all">false</exit>
    <step name="done" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/before"), wf.getReturn("/after-empty"), wf.getReturn("/box/inside"), wf.getState("/box") ?? "root"].join(",")]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '1,2,kept,root\n');
  const events = await logs(dir);
  const started = events.filter((event) => event.type === 'container-execution-start').map((event) => event.payload.definitionPath);
  assert.equal(started.includes('/empty'), true);
  assert.equal(started.includes('/skipped'), false);
  assert.equal(started.includes('/box'), true);
  const emptyEnd = events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/empty');
  assert.equal(emptyEnd.payload.outcome, 'succeeded');
  const boxEnds = events.filter((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box');
  assert.equal(boxEnds[0].payload.outcome, 'succeeded');
});

test('exit all closes nested and root containers and generated programs still run directly', async () => {
  const { dir, file } = await writeWorkflow('exit-all.xml', `<workflow>
    <scope name="box">
      <step name="keep" executor="code">export default () => "kept"</step>
      <exit stop="all">true</exit>
      <step name="skip" executor="code">export default () => { throw new Error("skip") }</step>
    </scope>
    <step name="later" executor="code">export default () => { throw new Error("later") }</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  assert.equal(product.runtimeAbi, '11');
  assert.equal(await executeBuiltProgram(product), 'kept');
  await rm(file);
  const direct = spawnSync(process.execPath, [product.programPath], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, 'kept\n');
  const events = await logs(dir);
  assert.equal(events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box').payload.outcome, 'succeeded');
  assert.equal(events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'succeeded');
  assert.equal(events.some((event) => event.type === 'cell-start' && event.payload.cell === 'later'), false);
});

test('program cache rejects an incompatible runtime ABI and old logs still replay', async () => {
  const { dir, file } = await writeWorkflow('abi.xml', `<workflow>
    <step name="n" executor="code">export default () => 7</step>
  </workflow>`);
  const first = spawnSync(process.execPath, [cli, 'build', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(first.status, 0, first.stderr);
  const program = first.stdout.trim();
  const second = spawnSync(process.execPath, [cli, 'build', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(second.stdout.trim(), program);
  const source = await readFile(program, 'utf8');
  assert.match(source, /"runtimeAbi":"11"/);
  await writeFile(program, source.replace(/"runtimeAbi":"11"/, '"runtimeAbi":"9"'));
  const incompatible = spawnSync(process.execPath, [program], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.notEqual(incompatible.status, 0);
  assert.match(incompatible.stderr, /incompatible/);

  const old = [
    { schemaVersion: '1', runId: 'old-run', type: 'run-start', sequence: 1, timestamp: '2026-01-01T00:00:00.000Z', payload: { workflow: 'x', cells: 1, environment: { lang: 'javascript', version: null, runtime: 'node@22.0.0', hash: 'h' }, nodes: [{ nodeId: '/n', kind: 'code', scope: '/', name: 'n', cell: 'n' }] } },
    { schemaVersion: '1', runId: 'old-run', type: 'cell-start', sequence: 2, timestamp: '2026-01-01T00:00:01.000Z', nodeId: '/n', visitId: 'v1', payload: { kind: 'code', scope: '/', name: 'n', cell: 'n' } },
    { schemaVersion: '1', runId: 'old-run', type: 'cell-end', sequence: 3, timestamp: '2026-01-01T00:00:02.000Z', nodeId: '/n', visitId: 'v1', payload: { kind: 'code', scope: '/', name: 'n', cell: 'n', status: 'succeeded', duration: 1 } },
    { schemaVersion: '1', runId: 'old-run', type: 'run-end', sequence: 4, timestamp: '2026-01-01T00:00:03.000Z', payload: { status: 'succeeded', result: 7 } },
  ];
  const snapshot = projectEvents(old);
  assert.equal(snapshot.status, 'succeeded');
  assert.equal(snapshot.nodes[0].status, 'succeeded');
  assert.deepEqual(snapshot.containers, []);
  const incomplete = projectEvents(old.filter((event) => event.type !== 'run-end'));
  assert.equal(incomplete.status, 'running');
});

test('nested container cleanup failure stops later sequential work and fails the root', async () => {
  const events = new EventPublisher('cleanup-nested');
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  await startInstance(root);
  const child = await lifecycle.enter('/box');
  child.own({ name: 'box-temp', close: async () => { throw new Error('box cleanup failed'); } });
  await assert.rejects(() => lifecycle.sync([]), /cleanup failed|box cleanup failed/);
  const cleanup = await lifecycle.finish('succeeded');
  assert.equal(cleanup.failures.some((failure) => failure.name === 'box-temp'), true);
  assert.equal(child.outcome, 'failed');
  assert.equal(lifecycle.outcome, 'failed');
  const childEnd = seen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box');
  const rootEnd = seen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/');
  assert.equal(childEnd.payload.outcome, 'failed');
  assert.equal(rootEnd.payload.outcome, 'failed');
  await events.close();
});

test('instance cleanup failure marks the instance and execution failed', async () => {
  const events = new EventPublisher('cleanup-instance');
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  await startInstance(root);
  root.currentInstance.own({ name: 'instance-temp', close: async () => { throw new Error('instance cleanup failed'); } });
  const cleanup = await lifecycle.finish('succeeded');
  assert.equal(cleanup.failures.some((failure) => failure.name === 'instance-temp'), true);
  assert.equal(root.currentInstance.outcome, 'failed');
  assert.equal(root.outcome, 'failed');
  assert.equal(lifecycle.outcome, 'failed');
  const instanceEnd = seen.find((event) => event.type === 'container-instance-end');
  const executionEnd = seen.find((event) => event.type === 'container-execution-end');
  assert.equal(instanceEnd.payload.outcome, 'failed');
  assert.equal(executionEnd.payload.outcome, 'failed');
  await events.close();
});

test('already closed child cleanup failure is retained by the parent', async () => {
  const events = new EventPublisher('cleanup-closed-child');
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  await startInstance(root);
  const child = await lifecycle.enter('/box');
  child.own({ name: 'closed-child', close: async () => { throw new Error('closed child cleanup failed'); } });
  await child.close('succeeded');
  assert.equal(child.state, 'closed');
  assert.equal(child.cleanup.failures[0].name, 'closed-child');
  const cleanup = await lifecycle.finish('succeeded');
  assert.equal(cleanup.failures.some((failure) => failure.name === 'closed-child'), true);
  assert.equal(root.outcome, 'failed');
  await events.close();
});

test('parent instance cancellation reaches child execution and does not let a closed parent start a child', async () => {
  const events = new EventPublisher('parent-instance-cancel');
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  await startInstance(root);
  const child = await lifecycle.enter('/box');
  await startInstance(child);
  root.currentInstance.cancel();
  assert.equal(root.currentInstance.signal.aborted, true);
  assert.equal(child.signal.aborted, true);
  assert.equal(child.currentInstance.signal.aborted, true);
  assert.equal(root.signal.aborted, false);
  child.cancel();
  assert.equal(root.signal.aborted, false);
  await assert.rejects(() => lifecycle.enter('/later'), /Cancel|running parent|cancelled/i);
  await lifecycle.finish('succeeded');
  assert.equal(child.outcome, 'cancelled');
  assert.equal(root.outcome, 'cancelled');
  await events.close();
});

test('cancellation after the last step does not report success', async () => {
  const { dir, file } = await writeWorkflow('after-last.xml', `<workflow>
    <step name="last" executor="code">export default () => "done"</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const seen = [];
  let live;
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      handle.subscribe((event) => {
        seen.push(event);
        if (event.type === 'cell-end' && event.payload.cell === 'last') handle.abort();
      });
      live = handle;
    },
  }), /cancel/i);
  const events = seen;
  assert.equal(events.some((event) => event.type === 'run-end'), false);
  assert.equal(events.find((event) => event.type === 'run-cancelled').payload.status, 'cancelled');
  assert.equal(events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'cancelled');
  const replayed = await replayRunEvents(live.logPath);
  assert.equal(replayed.status, 'cancelled');
  assert.deepEqual(observed(replayed), observed(live.getRunSnapshot()));
  assert.equal(replayed.history.mode, 'full');
  assert.equal(live.getRunSnapshot().history.mode, 'bounded');
});

test('finished root lifecycle cannot restart and repeated finish returns the same cleanup', async () => {
  const events = new EventPublisher('no-restart');
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  root.own({ name: 'root-temp', close: async () => { throw new Error('root cleanup failed'); } });
  const first = await lifecycle.finish('succeeded');
  const second = await lifecycle.finish('failed');
  assert.equal(first, second);
  assert.equal(lifecycle.outcome, 'failed');
  await assert.rejects(() => lifecycle.openRoot(), /already finished/);
  await assert.rejects(() => lifecycle.sync([]), /already finished/);
  await assert.rejects(() => lifecycle.enter('/box'), /already finished/);
  assert.equal(root.state, 'closed');
  assert.equal(root.outcome, 'failed');
  await events.close();
});

test('worker cleanup failure does not skip remaining cleanup or the terminal event', async () => {
  const events = new EventPublisher('worker-cleanup');
  const closed = [];
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  lifecycle.ownRoot({ name: 'worker-manager', close: async () => { closed.push('worker'); throw new Error('worker did not terminate'); } });
  root.own({ name: 'after-worker', close: async () => { closed.push('after-worker'); } });
  const cleanup = await lifecycle.finish('succeeded');
  assert.deepEqual(closed, ['after-worker', 'worker']);
  assert.equal(cleanup.failures.some((failure) => failure.name === 'worker-manager'), true);
  assert.equal(root.outcome, 'failed');
  await events.close();

  const { dir, file } = await writeWorkflow('worker-fail.xml', `<workflow>
    <step name="one" executor="code">export default () => 1</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const original = WorkerManager.prototype.close;
  WorkerManager.prototype.close = async function closeWithFailure() {
    await original.call(this);
    throw new Error('worker did not terminate');
  };
  const seen = [];
  let live;
  try {
    await assert.rejects(() => executeBuiltProgram(product, [], {
      onReady(handle) {
        live = handle;
        handle.subscribe((event) => { seen.push(event); });
      },
    }), /worker did not terminate|cleanup failed/);
  } finally {
    WorkerManager.prototype.close = original;
  }
  const logEvents = seen;
  assert.equal(logEvents.some((event) => event.type === 'run-end'), false);
  assert.equal(logEvents.find((event) => event.type === 'run-error').payload.status, 'failed');
  assert.match(logEvents.find((event) => event.type === 'run-error').payload.message, /worker did not terminate|cleanup failed/);
  const replayed = await replayRunEvents(live.logPath);
  assert.equal(replayed.status, 'failed');
  assert.deepEqual(observed(replayed), observed(live.getRunSnapshot()));
  assert.equal(replayed.history.mode, 'full');
  assert.equal(live.getRunSnapshot().history.mode, 'bounded');
});

test('terminal container events stay aligned with live projection and JSONL replay', async () => {
  const { dir, file } = await writeWorkflow('align.xml', `<workflow>
    <scope name="box">
      <step name="boom" executor="code">export default () => { throw new Error("boom") }</step>
    </scope>
    <step name="later" executor="code">export default () => { throw new Error("later") }</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const seen = [];
  let live;
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      live = handle;
      handle.subscribe((event) => { seen.push(event); });
    },
  }), /boom/);
  const events = seen;
  assert.equal(events.some((event) => event.type === 'cell-start' && event.payload.cell === 'later'), false);
  assert.equal(events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box').payload.outcome, 'failed');
  assert.equal(events.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'failed');
  assert.equal(events.find((event) => event.type === 'run-error').payload.status, 'failed');
  const replayed = await replayRunEvents(live.logPath);
  assert.equal(replayed.status, 'failed');
  assert.equal(replayed.containers.every((container) => container.status === 'failed'), true);
  assert.deepEqual(observed(replayed), observed(live.getRunSnapshot()));
  assert.equal(replayed.history.mode, 'full');
  assert.equal(live.getRunSnapshot().history.mode, 'bounded');
  assert.deepEqual(replayed, projectEvents(events));
});

test('cancellation during worker cleanup keeps root and run outcomes aligned', async () => {
  const { file } = await writeWorkflow('worker-abort.xml', `<workflow>
    <step name="one" executor="code">export default () => 1</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const seen = [];
  let live;
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      live = handle;
      handle.subscribe((event) => {
        seen.push(event);
        if (event.type === 'worker-close') handle.abort();
      });
    },
  }), /cancel/i);
  assert.equal(seen.some((event) => event.type === 'run-end'), false);
  assert.equal(seen.find((event) => event.type === 'run-cancelled').payload.status, 'cancelled');
  assert.equal(seen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'cancelled');
  const replayed = await replayRunEvents(live.logPath);
  assert.equal(replayed.status, 'cancelled');
  assert.equal(replayed.containers.find((container) => container.definitionPath === '/').status, 'cancelled');
  assert.deepEqual(observed(replayed), observed(live.getRunSnapshot()));
  assert.equal(replayed.history.mode, 'full');
  assert.equal(live.getRunSnapshot().history.mode, 'bounded');
});

test('cancellation during instance cleanup does not commit success', async () => {
  const events = new EventPublisher('instance-cleanup-cancel');
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  await startInstance(root);
  root.currentInstance.own({
    name: 'slow-instance',
    close: async () => { root.currentInstance.cancel(); },
  });
  await lifecycle.finish('succeeded');
  assert.equal(root.currentInstance.outcome, 'cancelled');
  assert.equal(root.outcome, 'cancelled');
  assert.equal(seen.find((event) => event.type === 'container-instance-end').payload.outcome, 'cancelled');
  assert.equal(seen.find((event) => event.type === 'container-execution-end').payload.outcome, 'cancelled');
  await events.close();
});

test('concurrent openRoot calls wait for one initialized root', async () => {
  const events = new EventPublisher('open-root-race');
  const seen = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  events.subscribe(async (event) => {
    seen.push(event);
    if (event.type === 'container-execution-start') {
      started();
      await gate;
    }
  });
  const lifecycle = new ContainerLifecycle(events);
  const first = lifecycle.openRoot();
  await entered;
  const second = lifecycle.openRoot();
  let secondResolved = false;
  void second.then(() => { secondResolved = true; });
  await Promise.resolve();
  assert.equal(secondResolved, false);
  release();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one, two);
  assert.equal(one.currentInstance, undefined);
  assert.equal(lifecycle.current, one);
  assert.equal(seen.filter((event) => event.type === 'container-execution-start').length, 1);
  assert.equal(seen.filter((event) => event.type === 'container-instance-start').length, 0);
  await lifecycle.finish('succeeded');
  await events.close();
});

test('finish waits for in-flight root initialization and closes the root', async () => {
  const events = new EventPublisher('finish-open-race');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  events.subscribe(async (event) => {
    if (event.type === 'container-execution-start') {
      started();
      await gate;
    }
  });
  const lifecycle = new ContainerLifecycle(events);
  const opening = lifecycle.openRoot();
  await entered;
  const finishing = lifecycle.finish('cancelled');
  release();
  const root = await opening;
  await finishing;
  assert.equal(root.state, 'closed');
  assert.equal(root.currentInstance, undefined);
  await events.close();
});

test('worker cleanup callback runs once and keeps an early close error', async () => {
  const events = new EventPublisher('worker-once');
  const lifecycle = new ContainerLifecycle(events);
  await lifecycle.openRoot();
  let calls = 0;
  lifecycle.ownRoot({
    name: 'worker-manager',
    close: async () => {
      calls += 1;
      throw new Error('worker did not terminate');
    },
  });
  lifecycle.cancel();
  const cleanup = await lifecycle.finish('cancelled');
  assert.equal(calls, 1);
  assert.equal(cleanup.failures.some((failure) => failure.name === 'worker-manager'), true);
  assert.equal(lifecycle.outcome, 'cancelled');
  await events.close();
});

test('nested cleanup failure is recorded once and distinct resources keep the same message', async () => {
  const events = new EventPublisher('cleanup-dedup');
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  await startInstance(root);
  const outer = await lifecycle.enter('/outer');
  await startInstance(outer);
  const inner = await lifecycle.enter('/outer/inner');
  inner.own({ name: 'inner-temp', close: async () => { throw new Error('same cleanup'); } });
  outer.own({ name: 'outer-temp', close: async () => { throw new Error('same cleanup'); } });
  root.own({ name: 'root-temp', close: async () => { throw new Error('same cleanup'); } });
  const cleanup = await lifecycle.finish('succeeded');
  assert.deepEqual(cleanup.failures.map((failure) => failure.name).sort(), ['inner-temp', 'outer-temp', 'root-temp']);
  assert.equal(cleanup.failures.length, 3);
  await events.close();
});

test('direct instance close still publishes one matching instance-end event', async () => {
  const events = new EventPublisher('instance-end-pair');
  const seen = [];
  events.subscribe((event) => { seen.push(event); });
  const lifecycle = new ContainerLifecycle(events);
  const root = await lifecycle.openRoot();
  await startInstance(root);
  await root.currentInstance.close('succeeded');
  await lifecycle.finish('succeeded');
  const starts = seen.filter((event) => event.type === 'container-instance-start');
  const ends = seen.filter((event) => event.type === 'container-instance-end');
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].payload.containerInstanceId, starts[0].payload.containerInstanceId);
  assert.equal(ends[0].payload.outcome, root.currentInstance.outcome);
  assert.equal(root.currentInstance.outcome, 'succeeded');
  await events.close();
});

test('onReady failure removes listeners and closes the publisher without masking the error', async () => {
  const { file } = await writeWorkflow('onready.xml', `<workflow>
    <step name="one" executor="code">export default () => 1</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const external = new AbortController();
  const beforeInt = process.listenerCount('SIGINT');
  const beforeTerm = process.listenerCount('SIGTERM');
  const beforeAbort = getEventListeners(external.signal, 'abort').length;
  await assert.rejects(() => executeBuiltProgram(product, [], {
    signal: external.signal,
    onReady() { throw new Error('ready failed'); },
  }), /ready failed/);
  assert.equal(process.listenerCount('SIGINT'), beforeInt);
  assert.equal(process.listenerCount('SIGTERM'), beforeTerm);
  assert.equal(getEventListeners(external.signal, 'abort').length, beforeAbort);
});

test('abort after committed root success keeps the run succeeded', async () => {
  const { file } = await writeWorkflow('commit-success.xml', `<workflow>
    <step name="one" executor="code">export default () => 1</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const seen = [];
  let live;
  const result = await executeBuiltProgram(product, [], {
    onReady(handle) {
      live = handle;
      handle.subscribe((event) => {
        seen.push(event);
        if (event.type === 'container-execution-end' && event.payload.definitionPath === '/') handle.abort();
      });
    },
  });
  assert.equal(result, 1);
  assert.equal(seen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'succeeded');
  assert.equal(seen.find((event) => event.type === 'run-end').payload.status, 'succeeded');
  assert.equal(seen.some((event) => event.type === 'run-cancelled' || event.type === 'run-error'), false);
  const replayed = await replayRunEvents(live.logPath);
  assert.equal(replayed.status, 'succeeded');
  assert.equal(replayed.containers.find((container) => container.definitionPath === '/').status, 'succeeded');
  assert.deepEqual(observed(replayed), observed(live.getRunSnapshot()));
  assert.equal(replayed.history.mode, 'full');
  assert.equal(live.getRunSnapshot().history.mode, 'bounded');
});

test('abort during worker cleanup after a failed step keeps the run failed', async () => {
  const { file } = await writeWorkflow('fail-cleanup.xml', `<workflow>
    <step name="boom" executor="code">export default () => { throw new Error("boom") }</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const seen = [];
  let live;
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      live = handle;
      handle.subscribe((event) => {
        seen.push(event);
        if (event.type === 'worker-close') handle.abort();
      });
    },
  }), /boom/);
  assert.equal(seen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'failed');
  assert.equal(seen.find((event) => event.type === 'run-error').payload.status, 'failed');
  assert.match(seen.find((event) => event.type === 'run-error').payload.message, /boom/);
  assert.equal(seen.some((event) => event.type === 'run-cancelled' || event.type === 'run-end'), false);
  const replayed = await replayRunEvents(live.logPath);
  assert.equal(replayed.status, 'failed');
  assert.equal(replayed.containers.find((container) => container.definitionPath === '/').status, 'failed');
  assert.deepEqual(observed(replayed), observed(live.getRunSnapshot()));
  assert.equal(replayed.history.mode, 'full');
  assert.equal(live.getRunSnapshot().history.mode, 'bounded');
});

test('abort during cleanup after a timeout keeps the run timed-out as run-error', async () => {
  const { file } = await writeWorkflow('timeout-cleanup.xml', `<workflow>
    <step name="slow" executor="code" timeout="40">export default () => new Promise(() => { setInterval(() => {}, 1000); })</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const seen = [];
  let live;
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      live = handle;
      handle.subscribe((event) => {
        seen.push(event);
        if (event.type === 'worker-close') handle.abort();
      });
    },
  }), /timed out after 40ms/);
  assert.equal(seen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'timed-out');
  assert.equal(seen.find((event) => event.type === 'run-error').payload.status, 'failed');
  assert.match(seen.find((event) => event.type === 'run-error').payload.message, /timed out after 40ms/);
  assert.equal(seen.some((event) => event.type === 'run-cancelled' || event.type === 'run-end'), false);
  const replayed = await replayRunEvents(live.logPath);
  assert.equal(replayed.status, 'failed');
  assert.equal(replayed.containers.find((container) => container.definitionPath === '/').status, 'timed-out');
  assert.deepEqual(observed(replayed), observed(live.getRunSnapshot()));
  assert.equal(replayed.history.mode, 'full');
  assert.equal(live.getRunSnapshot().history.mode, 'bounded');
});

test('abort before worker cleanup completes still reports cancelled', async () => {
  const { file } = await writeWorkflow('pre-commit-cancel.xml', `<workflow>
    <step name="one" executor="code">export default () => 1</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const seen = [];
  let live;
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      live = handle;
      handle.subscribe((event) => {
        seen.push(event);
        if (event.type === 'worker-close') handle.abort();
      });
    },
  }), /cancel/i);
  assert.equal(seen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'cancelled');
  assert.equal(seen.find((event) => event.type === 'run-cancelled').payload.status, 'cancelled');
  assert.equal(seen.some((event) => event.type === 'run-end' || event.type === 'run-error'), false);
  const replayed = await replayRunEvents(live.logPath);
  assert.equal(replayed.status, 'cancelled');
  assert.equal(replayed.containers.find((container) => container.definitionPath === '/').status, 'cancelled');
  assert.deepEqual(observed(replayed), observed(live.getRunSnapshot()));
  assert.equal(replayed.history.mode, 'full');
  assert.equal(live.getRunSnapshot().history.mode, 'bounded');
});
