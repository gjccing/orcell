import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventPublisher } from '../dist/events/publisher.js';
import { parseEventLog, projectEvents, replayRunEvents } from '../dist/events/replay.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { loadWorkflow, validateWorkflow } from '../dist/xml/workflow.js';

const cli = resolve('dist/cli.js');

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-control-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
}

function invoke(args, cwd, timeout = 20000) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd, timeout });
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

test('scope goto can jump forward and backward inside the same container', async () => {
  const { dir, file } = await writeWorkflow('local.xml', `<workflow>
    <scope name="box">
      <step name="inc" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
      <goto target="inc"><![CDATA[(wf.getState("n") ?? 0) < 2]]></goto>
      <goto target="done">true</goto>
      <step name="skip" executor="code">export default () => { throw new Error("skip") }</step>
      <step name="done" executor="code"><![CDATA[export default (wf) => wf.getState("n")]]></step>
    </scope>
    <output>wf.getReturn("/box/done")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '2\n');
});

test('nested goto can jump to a parent step and unwind inner containers', async () => {
  const { dir, file } = await writeWorkflow('unwind.xml', `<workflow>
    <step name="start" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    <scope name="A">
      <scope name="B">
        <goto target="/start"><![CDATA[(wf.getState("n") ?? 0) < 2]]></goto>
        <output>"b"</output>
      </scope>
      <output>"a"</output>
    </scope>
    <step name="done" executor="code"><![CDATA[export default (wf) => [wf.getState("n"), wf.getReturn("/A") ?? "none", wf.getReturn("/A/B") ?? "none"].join(",")]]></step>
    <output>wf.getReturn("/done")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '2,a,b\n');
  const events = await logs(dir);
  const aEnds = events.filter((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/A');
  const bEnds = events.filter((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/A/B');
  assert.equal(bEnds[0].payload.outcome, 'succeeded');
  assert.equal(aEnds[0].payload.outcome, 'succeeded');
  assert.equal(events.filter((event) => event.type === 'container-output-start' && event.payload.definitionPath === '/A/B').length, 1);
  assert.equal(events.filter((event) => event.type === 'container-output-start' && event.payload.definitionPath === '/A').length, 1);
});

test('goto true skips container output and goto false evaluates it', async () => {
  const once = await writeWorkflow('skip-once.xml', `<workflow>
    <step name="start" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    <scope name="box">
      <goto target="/again"><![CDATA[(wf.getState("n") ?? 0) < 2]]></goto>
      <output>"box"</output>
    </scope>
    <step name="again" executor="code">export default () => 0</step>
    <goto target="/start"><![CDATA[(wf.getState("n") ?? 0) < 2]]></goto>
    <step name="after" executor="code"><![CDATA[export default (wf) => [wf.getState("n"), wf.getReturn("/box") ?? "none"].join(",")]]></step>
    <output>wf.getReturn("/after")</output>
  </workflow>`);
  const onceRun = invoke(['exec', once.file], once.dir);
  assert.equal(onceRun.status, 0, onceRun.stderr);
  assert.equal(onceRun.stdout, '2,box\n');

  const stay = await writeWorkflow('stay-out.xml', `<workflow>
    <scope name="box">
      <goto target="/after">false</goto>
      <output>"box"</output>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => wf.getReturn("/box")]]></step>
    <output>wf.getReturn("/after")</output>
  </workflow>`);
  const stayRun = invoke(['exec', stay.file], stay.dir);
  assert.equal(stayRun.status, 0, stayRun.stderr);
  assert.equal(stayRun.stdout, 'box\n');
});

test('same-container goto does not recompute inputs', async () => {
  const { dir, file } = await writeWorkflow('input.xml', `<workflow>
    <scope name="box">
      <input name="label"><![CDATA[(wf.getReturns("/box/mark") ?? []).length]]></input>
      <step name="mark" executor="code"><![CDATA[export default (wf) => wf.input("label")]]></step>
      <goto target="mark"><![CDATA[(wf.getReturns("/box/mark") ?? []).length < 2]]></goto>
    </scope>
    <output>JSON.stringify(wf.getReturns("/box/mark"))</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [0, 0]);
});

test('illegal goto targets are rejected even when the condition is false', async () => {
  const child = await writeWorkflow('child.xml', `<workflow>
    <goto target="/box/inside">false</goto>
    <scope name="box"><step name="inside" executor="code">export default () => 1</step></scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(child.file), /not a direct step/);

  const sibling = await writeWorkflow('sibling.xml', `<workflow>
    <scope name="left">
      <goto target="/right/inside">false</goto>
    </scope>
    <scope name="right"><step name="inside" executor="code">export default () => 1</step></scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(sibling.file), /not a direct step/);

  const container = await writeWorkflow('container.xml', `<workflow>
    <goto target="/box">true</goto>
    <scope name="box"><step name="inside" executor="code">export default () => 1</step></scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(container.file), /was not found/);
});

test('isolated scopes may jump outward without changing goto legality', async () => {
  const { dir, file } = await writeWorkflow('iso-goto.xml', `<workflow>
    <step name="start" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    <scope name="box" isolated="true">
      <input name="n">wf.getState("n")</input>
      <goto target="/start"><![CDATA[wf.input("n") < 2]]></goto>
      <step name="inside" executor="code">export default () => 9</step>
      <output>wf.getReturn("inside")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '9\n');
});

test('goto can reenter a container through a preceding legal step', async () => {
  const { dir, file } = await writeWorkflow('reenter.xml', `<workflow>
    <step name="again" executor="code">export default () => 0</step>
    <scope name="box">
      <input name="visit"><![CDATA[(wf.getReturns("/box") ?? []).length]]></input>
      <step name="inside" executor="code"><![CDATA[export default (wf) => wf.input("visit") + 1]]></step>
      <output>wf.getReturn("inside")</output>
    </scope>
    <goto target="/again"><![CDATA[(wf.getReturns("/box") ?? []).length < 2]]></goto>
    <output>wf.getReturns("/box").join(",")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '1,2\n');
});

test('cleanup failure blocks a goto unwind', async () => {
  const events = new EventPublisher('goto-cleanup');
  const runtime = new Runtime(new WorkflowContext([]), events, new ExecutorRegistry(), { evaluate: async () => true });
  await runtime.openRoot();
  await runtime.startInstance();
  await runtime.enterContainer('/box');
  runtime.lifecycle.current.own({ name: 'box-temp', close: async () => { throw new Error('box cleanup failed'); } });
  await assert.rejects(() => runtime.unwindContainers([]), /cleanup failed|box cleanup failed/);
  await runtime.failContainers(new Error('box cleanup failed'));
  await events.close();
});

test('exit scope runs output and exit all skips pending output', async () => {
  const scoped = await writeWorkflow('exit-scope.xml', `<workflow>
    <scope name="box">
      <step name="keep" executor="code">export default () => 3</step>
      <exit>true</exit>
      <output>wf.getReturn("keep") + 1</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const scopedRun = invoke(['exec', scoped.file], scoped.dir);
  assert.equal(scopedRun.status, 0, scopedRun.stderr);
  assert.equal(scopedRun.stdout, '4\n');

  const all = await writeWorkflow('exit-all.xml', `<workflow>
    <scope name="A">
      <scope name="B">
        <exit stop="all">true</exit>
        <output>"b"</output>
      </scope>
      <output>"a"</output>
    </scope>
    <output>"root"</output>
  </workflow>`);
  const allRun = invoke(['exec', all.file], all.dir);
  assert.equal(allRun.status, 0, allRun.stderr);
  const allEvents = await logs(all.dir);
  assert.equal(allEvents.some((event) => event.type === 'container-output-start'), false);

  const cont = await writeWorkflow('exit-false.xml', `<workflow>
    <scope name="box">
      <exit>false</exit>
      <step name="keep" executor="code">export default () => 8</step>
      <output>wf.getReturn("keep")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const contRun = invoke(['exec', cont.file], cont.dir);
  assert.equal(contRun.status, 0, contRun.stderr);
  assert.equal(contRun.stdout, '8\n');
});

test('output failure stops later sequential nodes', async () => {
  const { dir, file } = await writeWorkflow('out-fail.xml', `<workflow>
    <scope name="box">
      <step name="keep" executor="code">export default () => 1</step>
      <output>undefined</output>
    </scope>
    <step name="after" executor="code">export default () => { throw new Error("after") }</step>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /undefined|Output/);
  assert.doesNotMatch(run.stderr, /after/);
});

test('cancellation during unwinding keeps a cancelled outcome', async () => {
  const events = new EventPublisher('goto-cancel');
  const controller = new AbortController();
  const runtime = new Runtime(new WorkflowContext([]), events, new ExecutorRegistry(), { evaluate: async () => true }, controller.signal);
  await runtime.openRoot();
  await runtime.startInstance();
  await runtime.enterContainer('/box');
  runtime.lifecycle.current.own({
    name: 'slow',
    close: async () => {
      controller.abort();
      runtime.cancelContainers();
    },
  });
  await runtime.unwindContainers([]);
  const cleanup = await runtime.finishContainers('cancelled');
  assert.equal(runtime.lifecycle.outcome, 'cancelled');
  assert.equal(cleanup.failures.length, 0);
  await events.close();
});

test('goto unwind keeps the shared worker and paired lifecycle events', async () => {
  const { dir, file } = await writeWorkflow('worker.xml', `<workflow>
    <step name="start" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    <scope name="box">
      <step name="pid" executor="code">export default () => process.pid</step>
      <goto target="/start"><![CDATA[(wf.getState("n") ?? 0) < 2]]></goto>
    </scope>
    <output>JSON.stringify(wf.getReturns("/box/pid"))</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  const pids = JSON.parse(run.stdout);
  assert.equal(pids.length, 2);
  assert.equal(pids[0], pids[1]);
  const logName = (await readdir(join(dir, '.workflow'))).find((name) => name.endsWith('.log'));
  const events = parseEventLog(await readFile(join(dir, '.workflow', logName), 'utf8'));
  const replayed = await replayRunEvents(join(dir, '.workflow', logName));
  assert.deepEqual(replayed, projectEvents(events));
  const starts = events.filter((event) => event.type === 'container-execution-start' && event.payload.definitionPath === '/box');
  const ends = events.filter((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/box');
  assert.equal(starts.length, ends.length);
  assert.equal(starts.length, 2);
  await loadWorkflow(file);
});
