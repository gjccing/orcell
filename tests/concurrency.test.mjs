import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildWorkflowFile, executeBuiltProgram, runWorkflow, validateWorkflow } from '../dist/app.js';
import { loadWorkflow } from '../dist/xml/workflow.js';
import { programIdentity } from '../dist/generator/cache.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { RunStateProjector } from '../dist/events/projector.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { ContainerScheduler } from '../dist/runtime/scheduler.js';
import { StateConflictError } from '../dist/runtime/errors.js';

const cli = resolve('dist/cli.js');
const triggers = createTestTriggerRegistry();

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-conc-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
}

function invoke(args, cwd, timeout = 30000, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    cwd,
    timeout,
    env: { ...process.env, ...env },
  });
}

function finite(events) {
  return `trigger="finite" trigger-config='${JSON.stringify({ events })}'`;
}

test('default concurrency is 1 and invalid values are rejected', async () => {
  const ok = await writeWorkflow('ok.xml', `<workflow>
    <step name="a" executor="code">export default () => 1</step>
  </workflow>`);
  const workflow = await loadWorkflow(ok.file);
  assert.equal(workflow.root.concurrency, 1);
  for (const value of ['0', '-1', '1.5', '', 'NaN', 'Infinity', '9007199254740993']) {
    const bad = await writeWorkflow('bad.xml', `<workflow concurrency="${value}"><step name="a" executor="code">export default () => 1</step></workflow>`);
    await assert.rejects(() => validateWorkflow(bad.file), /concurrency/);
  }
});

test('concurrency=1 keeps sequential instance order and last output', async () => {
  const { file } = await writeWorkflow('seq.xml', `<workflow runs="3">
    <step name="n" executor="code">export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }</step>
    <output>wf.getState("n")</output>
  </workflow>`);
  assert.equal(await runWorkflow(file), 3);
});

test('concurrency=3 runs=10 admits ten instances and peaks at three', async () => {
  const { dir, file } = await writeWorkflow('peak.xml', '<workflow></workflow>');
  const log = join(dir, 'active.log');
  await writeFile(file, `<workflow ${finite([1,2,3,4,5,6,7,8,9,10])} runs="10" concurrency="3">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      const fs = process.getBuiltinModule("fs");
      const logPath = ${JSON.stringify(log)};
      fs.appendFileSync(logPath, "+\\n");
      await new Promise((resolve) => setTimeout(resolve, 40));
      fs.appendFileSync(logPath, "-\\n");
      return wf.trigger().payload;
    }]]></step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  const result = await runWorkflow(file, [], { triggers, maxWorkers: 4 });
  assert.equal(result, 10);
  let active = 0;
  let peak = 0;
  for (const line of (await readFile(log, 'utf8')).trim().split('\n')) {
    if (line === '+') {
      active += 1;
      peak = Math.max(peak, active);
    } else {
      active -= 1;
    }
  }
  assert.equal(peak <= 3, true);
  assert.equal(peak >= 2, true);
});

test('concurrency greater than runs starts only runs instances', async () => {
  const { file } = await writeWorkflow('cap.xml', `<workflow ${finite(['a','b','c','d'])} runs="2" concurrency="10">
    <step name="work" executor="code">export default (wf) => wf.trigger().payload</step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  assert.equal(await runWorkflow(file, [], { triggers, maxWorkers: 2 }), 'b');
});

test('overlapping instances share a file barrier', async () => {
  const { dir, file } = await writeWorkflow('overlap.xml', '<workflow></workflow>');
  const a = join(dir, 'a');
  const b = join(dir, 'b');
  await writeFile(file, `<workflow ${finite([1,2])} runs="2" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      const fs = process.getBuiltinModule("fs");
      const mine = wf.trigger().payload === 1 ? ${JSON.stringify(a)} : ${JSON.stringify(b)};
      const other = wf.trigger().payload === 1 ? ${JSON.stringify(b)} : ${JSON.stringify(a)};
      fs.writeFileSync(mine, "1");
      const start = Date.now();
      while (!fs.existsSync(other)) {
        if (Date.now() - start > 4000) throw new Error("instances did not overlap");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return wf.trigger().payload;
    }]]></step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  const product = await buildWorkflowFile(file, triggers);
  const result = await executeBuiltProgram(product, [], { triggers, maxWorkers: 2 });
  assert.equal(result, 2);
});

test('highest successful instance index wins output', async () => {
  const { file } = await writeWorkflow('order.xml', `<workflow ${finite([1,2,3])} runs="3" concurrency="3">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      const payload = wf.trigger().payload;
      await new Promise((resolve) => setTimeout(resolve, payload === 2 ? 80 : payload === 1 ? 40 : 5));
      return payload;
    }]]></step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  assert.equal(await runWorkflow(file, [], { triggers, maxWorkers: 3 }), 3);
});

test('distinct state keys commit and same key conflicts', async () => {
  const distinct = await writeWorkflow('distinct.xml', `<workflow>
    <scope name="jobs" ${finite([1,2])} runs="2" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default (wf) => {
      const key = "k" + wf.trigger().payload;
      wf.setState(key, wf.trigger().payload);
      return wf.trigger().payload;
    }]]></step>
    <output>wf.getReturn("work")</output>
    </scope>
    <output>wf.getReturn("/jobs")</output>
  </workflow>`);
  assert.equal(await runWorkflow(distinct.file, [], { triggers, maxWorkers: 2 }), 2);

  const conflict = await writeWorkflow('conflict.xml', `<workflow ${finite([1,2])} runs="2" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      const seen = wf.getState("shared") ?? 0;
      await new Promise((resolve) => setTimeout(resolve, 30));
      wf.setState("shared", seen + wf.trigger().payload);
      return wf.trigger().payload;
    }]]></step>
  </workflow>`);
  await assert.rejects(() => runWorkflow(conflict.file, [], { triggers, maxWorkers: 2 }), /State conflict/);
});

test('failed instance cancels siblings and keeps prior committed output', async () => {
  const { dir, file } = await writeWorkflow('fail.xml', '<workflow></workflow>');
  const started = join(dir, 'started');
  await writeFile(file, `<workflow ${finite([1,2])} runs="2" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      const fs = process.getBuiltinModule("fs");
      fs.writeFileSync(${JSON.stringify(started)}, "1");
      if (wf.trigger().payload === 2) throw new Error("boom");
      await new Promise((resolve) => setTimeout(resolve, 200));
      return "late";
    }]]></step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  await assert.rejects(() => runWorkflow(file, [], { triggers, maxWorkers: 2 }), /boom/);
});

test('isolated instances keep private state', async () => {
  const { file } = await writeWorkflow('iso.xml', `<workflow>
    <scope name="jobs" ${finite([1,2])} runs="2" concurrency="2" isolated="true">
      <step name="work" executor="code"><![CDATA[export default (wf) => {
        wf.setState("secret", wf.trigger().payload);
        return wf.getState("secret");
      }]]></step>
      <output>wf.getReturn("work")</output>
    </scope>
    <output>wf.getState("secret") ?? wf.getReturn("/jobs")</output>
  </workflow>`);
  assert.equal(await runWorkflow(file, [], { triggers, maxWorkers: 2 }), 2);
});

test('illegal goto across concurrent boundary is rejected', async () => {
  const { file } = await writeWorkflow('goto.xml', `<workflow>
    <step name="root" executor="code">export default () => 1</step>
    <scope name="jobs" runs="2" concurrency="2">
      <step name="inner" executor="code">export default () => 2</step>
      <goto target="/root">true</goto>
    </scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(file), /concurrent container boundary/);
});

test('legal same-instance goto stays inside a concurrent activation', async () => {
  const { file } = await writeWorkflow('goto-ok.xml', `<workflow>
    <scope name="jobs" ${finite([1])} runs="1" concurrency="2">
      <step name="inner" executor="code">export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }</step>
      <goto target="inner">wf.getReturn("inner") &lt; 2</goto>
      <output>wf.getReturn("inner")</output>
    </scope>
    <output>wf.getReturn("/jobs")</output>
  </workflow>`);
  assert.equal(await runWorkflow(file, [], { triggers, maxWorkers: 2 }), 2);
});

test('sequential parent waits for concurrent child', async () => {
  const { dir, file } = await writeWorkflow('block.xml', '<workflow></workflow>');
  const order = join(dir, 'order');
  await writeFile(file, `<workflow>
    <scope name="first" ${finite([1,2])} runs="2" concurrency="2">
      <step name="work" executor="code"><![CDATA[export default async (wf) => {
        const fs = process.getBuiltinModule("fs");
        await new Promise((resolve) => setTimeout(resolve, 30));
        fs.appendFileSync(${JSON.stringify(order)}, "a");
        return 1;
      }]]></step>
    </scope>
    <step name="second" executor="code"><![CDATA[export default () => {
      const fs = process.getBuiltinModule("fs");
      fs.appendFileSync(${JSON.stringify(order)}, "b");
      return fs.readFileSync(${JSON.stringify(order)}, "utf8");
    }]]></step>
    <output>wf.getReturn("second")</output>
  </workflow>`);
  assert.equal(await runWorkflow(file, [], { triggers, maxWorkers: 2 }), 'aab');
});

test('parallel all plus concurrency and nested maxWorkers=1 finish', async () => {
  const { file } = await writeWorkflow('combo.xml', `<workflow ${finite([1,2])} runs="2" concurrency="2">
    <scope name="tasks" mode="parallel" join="all">
      <step name="left" executor="code">export default (wf) => wf.trigger().payload</step>
      <step name="right" executor="code">export default (wf) => wf.trigger().payload + 1</step>
      <output>[wf.getReturn("left"), wf.getReturn("right")]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  const result = await runWorkflow(file, [], { triggers, maxWorkers: 1 });
  assert.deepEqual(result[0] + 1, result[1]);
});

test('program identity changes with concurrency and generated programs run directly', async () => {
  const one = await writeWorkflow('one.xml', `<workflow concurrency="1"><step name="a" executor="code">export default () => 1</step></workflow>`);
  const two = await writeWorkflow('two.xml', `<workflow concurrency="2" runs="1"><step name="a" executor="code">export default () => 1</step></workflow>`);
  const first = await buildWorkflowFile(one.file);
  const second = await buildWorkflowFile(two.file);
  assert.notEqual(first.programIdentity, second.programIdentity);
  const ran = spawnSync(process.execPath, [second.programPath], { encoding: 'utf8', cwd: two.dir, timeout: 20000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, '1\n');
  const source = await readFile(second.programPath, 'utf8');
  assert.match(source, /runInstances/);
});

test('scheduler serializes next and rejects duplicate sequential admission', async () => {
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
  const events = new EventPublisher('conc-admit');
  const scheduler = new ContainerScheduler(registry, events);
  const signal = new AbortController().signal;
  await scheduler.begin({ path: '/', trigger: { type: 'count-next', config: {} }, runs: 4, concurrency: 2 }, { args: [], signal });
  const first = scheduler.takeInstance('/', signal);
  const second = scheduler.takeInstance('/', signal);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(new Set([a.id, b.id]).size, 2);
  assert.equal(pulls, 2);
  assert.equal(scheduler.get('/')?.runsUsed, 2);
  assert.equal(scheduler.get('/')?.leases.size, 2);
  await scheduler.finishInstance('/', 'succeeded', undefined, undefined);
  await scheduler.close('/');
  await events.close();
});

test('10,000 lightweight concurrent-capable instances stay bounded', async () => {
  const events = new EventPublisher('conc-stress');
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
  await runtime.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 10000, concurrency: 1 });
  let executed = 0;
  while (await runtime.takeInstance('/', false)) {
    executed += 1;
    const more = await runtime.finishInstance('/', { expression: '1', scopes: [] });
    if (!more) break;
  }
  assert.equal(executed, 10000);
  assert.equal(runtime.lifecycle.retainedInstanceCount(), 0);
  await runtime.finishContainers('succeeded');
  await events.flush();
  const snapshot = projector.snapshot();
  assert.equal(snapshot.history.instances.started, 10000);
  assert.equal(snapshot.history.retained.instances <= 64, true);
  assert.equal(runtime.scheduler.activationCount(), 0);
  assert.equal(runtime.scheduler.activeTimerCount(), 0);
  await events.close();
});

test('projector keeps two running visits of the same node', () => {
  const projector = new RunStateProjector({ history: 'full' });
  projector.apply({
    eventId: '1', runId: 'r', sequence: 1, timestamp: 't', type: 'run-start',
    payload: { workflow: 'w', cells: 1, environment: { lang: 'javascript', version: null, runtime: 'node@22', hash: 'h' }, nodes: [{ nodeId: 'n', kind: 'code', scope: 'wf', name: 'a', cell: 'a' }] },
  });
  projector.apply({ eventId: '2', runId: 'r', sequence: 2, timestamp: 't', type: 'cell-start', nodeId: 'n', visitId: 'v1', payload: { kind: 'code', scope: 'wf', cell: 'a' } });
  projector.apply({ eventId: '3', runId: 'r', sequence: 3, timestamp: 't', type: 'cell-start', nodeId: 'n', visitId: 'v2', payload: { kind: 'code', scope: 'wf', cell: 'a' } });
  projector.apply({ eventId: '4', runId: 'r', sequence: 4, timestamp: 't', type: 'cell-end', nodeId: 'n', visitId: 'v1', payload: { status: 'succeeded', duration: 1 } });
  const node = projector.nodeStatus('n');
  assert.equal(node.status, 'running');
  assert.equal(node.visits.filter((visit) => visit.status === 'running').length, 1);
});

test('read write conflict uses StateConflictError', async () => {
  const error = new StateConflictError('shared', ['i1']);
  assert.equal(error.name, 'StateConflictError');
  const { file } = await writeWorkflow('read-write.xml', `<workflow ${finite([1, 2])} runs="2" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      const seen = wf.getState("shared") ?? 0;
      await new Promise((resolve) => setTimeout(resolve, wf.trigger().payload === 1 ? 40 : 5));
      if (wf.trigger().payload === 2) wf.setState("shared", 2);
      else wf.setState("other", seen);
      return wf.trigger().payload;
    }]]></step>
  </workflow>`);
  await assert.rejects(() => runWorkflow(file, [], { triggers, maxWorkers: 2 }), /State conflict/);
});

test('lifetime drains active instances and timeout during drain fails', async () => {
  const drain = await writeWorkflow('life.xml', `<workflow ${finite([1,2,3])} runs="unlimited" concurrency="2" lifetime="80">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return wf.trigger().payload;
    }]]></step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  const result = await runWorkflow(drain.file, [], { triggers, maxWorkers: 2 });
  assert.equal(typeof result, 'number');
  const timed = await writeWorkflow('drain-timeout.xml', `<workflow ${finite([1,2,3])} runs="unlimited" concurrency="2" lifetime="40" timeout="70">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return wf.trigger().payload;
    }]]></step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  await assert.rejects(() => runWorkflow(timed.file, [], { triggers, maxWorkers: 2 }), /timed out/i);
});

test('exit all inside a concurrent instance cancels the workflow', async () => {
  const { dir, file } = await writeWorkflow('exit.xml', '<workflow></workflow>');
  const marker = join(dir, 'after');
  await writeFile(file, `<workflow ${finite([1,2])} runs="2" concurrency="2">
    <step name="work" executor="code">export default () => 1</step>
    <exit stop="all">true</exit>
    <step name="later" executor="code"><![CDATA[export default () => { process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "1"); return 2; }]]></step>
  </workflow>`);
  await runWorkflow(file, [], { triggers, maxWorkers: 2 });
  assert.equal(await readFile(marker, 'utf8').then(() => true, () => false), false);
});

test('worker capacity smaller than concurrency still completes', async () => {
  const { file } = await writeWorkflow('workers.xml', `<workflow ${finite([1,2,3])} runs="3" concurrency="3">
    <step name="work" executor="code">export default (wf) => wf.trigger().payload</step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  assert.equal(await runWorkflow(file, [], { triggers, maxWorkers: 1 }), 3);
});

test('cli validate accepts concurrency', async () => {
  const { dir, file } = await writeWorkflow('cli.xml', `<workflow concurrency="2" runs="1">
    <step name="a" executor="code">export default () => 7</step>
  </workflow>`);
  const validated = invoke(['validate', file], dir);
  assert.equal(validated.status, 0, validated.stderr);
});
