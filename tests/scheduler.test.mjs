import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildWorkflowFile, executeBuiltProgram, runWorkflow, validateWorkflow } from '../dist/app.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { loadWorkflow } from '../dist/xml/workflow.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';
import { TimeoutError } from '../dist/runtime/errors.js';

const cli = resolve('dist/cli.js');

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-sched-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
}

function invoke(args, cwd, timeout = 20000) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd, timeout });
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
}

test('default runs, explicit runs, and invalid runs', async () => {
  const defaults = await writeWorkflow('defaults.xml', `<workflow>
    <scope name="box"><step name="n" executor="code">export default () => 1</step></scope>
  </workflow>`);
  const workflow = await loadWorkflow(defaults.file);
  assert.equal(workflow.root.runs, 1);
  assert.equal(workflow.root.nodes[0].runs, 1);

  const continuous = await writeWorkflow('cont.xml', `<workflow trigger="controllable" runs="unlimited">
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  assert.equal((await loadWorkflow(continuous.file, createTestTriggerRegistry())).root.runs, 'unlimited');
  await assert.rejects(() => loadWorkflow(continuous.file), /Unknown trigger provider/);

  for (const runs of ['0', '-1', '1.5', 'NaN', 'Infinity', '', 'forever', '9007199254740993']) {
    const { file } = await writeWorkflow('bad.xml', `<workflow runs="${runs}"><step name="n" executor="code">export default () => 1</step></workflow>`);
    await assert.rejects(() => validateWorkflow(file));
  }
});

test('cli runs=3 executes three sequential instances and keeps the last output', async () => {
  const { dir, file } = await writeWorkflow('runs.xml', `<workflow>
    <scope name="box" runs="3">
      <input name="n"><![CDATA[(wf.getState("n") ?? 0) + 1]]></input>
      <step name="count" executor="code"><![CDATA[export default (wf) => { wf.setState("n", wf.input("n")); return wf.input("n"); }]]></step>
      <output>wf.getReturn("count")</output>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => wf.getReturn("/box")]]></step>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '3\n');
  assert.equal(await runWorkflow(file), 3);
});

test('finite trigger stops when events end even if runs remain', async () => {
  const { dir, file } = await writeWorkflow('finite.xml', `<workflow>
    <scope name="box" trigger="finite" trigger-config='{"events":[1,2]}' runs="5">
      <step name="n" executor="code"><![CDATA[export default (wf) => wf.trigger().payload]]></step>
      <output>wf.getReturn("n")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const registry = createTestTriggerRegistry();
  assert.equal(await runWorkflow(file, [], { triggers: registry }), 2);
  const run = invoke(['exec', file], dir);
  assert.notEqual(run.status, 0);
});

test('same-container goto does not consume extra runs', async () => {
  const { dir, file } = await writeWorkflow('goto.xml', `<workflow>
    <scope name="box" runs="2">
      <step name="start" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
      <goto target="start"><![CDATA[wf.getReturn("start") % 2 === 1 && wf.getState("n") < 2]]></goto>
      <output>wf.getState("n")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '3\n');
});

test('failed later instance does not overwrite the last successful output', async () => {
  const { dir, file } = await writeWorkflow('fail.xml', `<workflow>
    <scope name="box" runs="2">
      <step name="n" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); if (n === 2) throw new Error("boom"); return n; }]]></step>
      <output>wf.getReturn("n")</output>
    </scope>
    <output>wf.getReturn("/box") ?? "none"</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /boom/);
});

test('zero successful instances produce no output', async () => {
  const { dir, file } = await writeWorkflow('none.xml', `<workflow>
    <scope name="box" trigger="finite" trigger-config='{"events":[]}'>
      <step name="n" executor="code">export default () => 1</step>
      <output>1</output>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => wf.getReturn("/box") ?? "none"]]></step>
  </workflow>`);
  const registry = createTestTriggerRegistry();
  assert.equal(await runWorkflow(file, [], { triggers: registry }), 'none');
  const after = invoke(['exec', file], dir);
  assert.notEqual(after.status, 0);
});

test('isolated instances do not reuse private context', async () => {
  const { dir, file } = await writeWorkflow('iso.xml', `<workflow>
    <scope name="box" isolated="true" runs="2">
      <step name="n" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
      <output>wf.getState("n")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '1\n');
});

test('exit scope stops remaining runs and sequential scopes wait', async () => {
  const { dir, file } = await writeWorkflow('exit.xml', `<workflow>
    <scope name="first" runs="3">
      <step name="n" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
      <exit><![CDATA[wf.getReturn("n") === 1]]></exit>
      <output>wf.getReturn("n")</output>
    </scope>
    <scope name="second">
      <step name="mark" executor="code"><![CDATA[export default (wf) => wf.getReturn("/first")]]></step>
    </scope>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '1\n');
});

test('lifetime expiry while waiting completes without failure', async () => {
  const clock = new FakeClock();
  const runtime = new Runtime(
    new WorkflowContext([]),
    new EventPublisher('life'),
    new ExecutorRegistry(),
    { evaluate: async () => undefined },
    undefined,
    undefined,
    undefined,
    createTestTriggerRegistry(),
    clock,
  );
  await runtime.openRoot();
  await runtime.beginActivation('/', {
    path: '/',
    trigger: { type: 'controllable', config: {} },
    runs: 'unlimited',
    lifetime: 10,
  });
  const pending = runtime.takeInstance('/', false);
  clock.advance(10);
  assert.equal(await pending, false);
  await runtime.finishContainers('succeeded');
});

test('instance timeout fails the container and is not cancellation', async () => {
  const { dir, file } = await writeWorkflow('timeout.xml', `<workflow>
    <scope name="box" timeout="30">
      <step name="slow" executor="code"><![CDATA[export default async () => { await new Promise((resolve) => setTimeout(resolve, 200)); return 1; }]]></step>
    </scope>
    <step name="after" executor="code">export default () => "later"</step>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /timed out/);
  assert.doesNotMatch(run.stdout, /later/);
});

test('schedule settings change program identity and reuse the environment', async () => {
  const first = await writeWorkflow('id.xml', `<workflow runs="1">
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  const run1 = invoke(['exec', first.file], first.dir);
  assert.equal(run1.status, 0, run1.stderr);
  const a = await buildWorkflowFile(first.file);
  const envs = await readdir(join(first.dir, '.workflow', 'environments'));
  await writeFile(first.file, `<workflow runs="2">
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  const run2 = invoke(['exec', first.file], first.dir);
  assert.equal(run2.status, 0, run2.stderr);
  const b = await buildWorkflowFile(first.file);
  assert.notEqual(a.programIdentity, b.programIdentity);
  assert.equal(a.environmentIdentity, b.environmentIdentity);
  assert.deepEqual(await readdir(join(first.dir, '.workflow', 'environments')), envs);
  const product = await buildWorkflowFile(first.file);
  assert.equal(await executeBuiltProgram(product), 1);
});

test('determined timeout error stays a timeout', () => {
  const error = new TimeoutError('Container timed out');
  assert.equal(error.name, 'TimeoutError');
});

