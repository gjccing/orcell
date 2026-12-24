import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorkflow } from '../dist/app.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';

const triggers = createTestTriggerRegistry();

async function writeWorkflow(xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cross-'));
  const file = join(dir, 'workflow.xml');
  await writeFile(file, xml);
  return { dir, file };
}

function hangRegistry(options = {}) {
  const registry = createTestTriggerRegistry();
  const state = { nextCalls: 0, aborted: 0, stop: 0, dispose: 0 };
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
          return await new Promise((_, reject) => {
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

test('concurrent instances each join parallel branches and keep distinct trigger payloads', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const log = join(dir, 'join.txt');
  await writeFile(file, `<workflow trigger="finite" trigger-config='{"events":[4,8]}' runs="2" concurrency="2">
    <step name="role" executor="code">export default (wf) => wf.trigger().payload</step>
    <scope name="tasks" mode="parallel" join="all">
      <step name="left" executor="code"><![CDATA[export default (wf) => {
        const fs = process.getBuiltinModule("fs");
        const payload = wf.getReturn("/role");
        fs.appendFileSync(${JSON.stringify(log)}, String(payload) + "\\n");
        return payload;
      }]]></step>
      <step name="right" executor="code">export default (wf) => wf.getReturn("/role")</step>
      <output>[wf.getReturn("left"), wf.getReturn("right")]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  const result = await runWorkflow(file, [], { triggers, maxWorkers: 4 });
  assert.deepEqual(result[0], result[1]);
  const rows = (await readFile(log, 'utf8')).trim().split('\n').map(Number).sort((a, b) => a - b);
  assert.deepEqual(rows, [4, 8]);
});

test('concurrent instances each join race and discard loser mutations', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const log = join(dir, 'race.jsonl');
  await writeFile(file, `<workflow>
    <scope name="jobs" trigger="finite" trigger-config='{"events":[3,7]}' runs="2" concurrency="2" isolated="true">
      <step name="role" executor="code">export default (wf) => wf.trigger().payload</step>
      <scope name="tasks" mode="parallel" join="race">
        <step name="fast" executor="code"><![CDATA[export default (wf) => {
          const fs = process.getBuiltinModule("fs");
          wf.setState("winner", wf.getReturn("/jobs/role"));
          fs.writeFileSync(${JSON.stringify(join(dir, 'fast-done'))} + "-" + wf.getReturn("/jobs/role"), "1");
          return wf.getReturn("/jobs/role");
        }]]></step>
        <step name="slow" executor="code"><![CDATA[export default async (wf) => {
          const fs = process.getBuiltinModule("fs");
          const flag = ${JSON.stringify(join(dir, 'fast-done'))} + "-" + wf.getReturn("/jobs/role");
          const start = Date.now();
          while (!fs.existsSync(flag)) {
            if (Date.now() - start > 4000) throw new Error("fast barrier");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          wf.setState("loser", wf.getReturn("/jobs/role"));
          return 0;
        }]]></step>
        <output>JSON.stringify({ winner: wf.getState("winner") ?? null, loser: wf.getState("loser") ?? null })</output>
      </scope>
      <step name="mark" executor="code"><![CDATA[export default (wf) => {
        const fs = process.getBuiltinModule("fs");
        const seen = JSON.parse(wf.getReturn("/jobs/tasks"));
        const row = { winner: seen.winner, loser: seen.loser, role: wf.getReturn("/jobs/role") };
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(row) + "\\n");
        return row;
      }]]></step>
      <output>wf.getReturn("mark")</output>
    </scope>
  </workflow>`);
  await runWorkflow(file, [], { triggers, maxWorkers: 4 });
  const rows = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.role).sort((a, b) => a - b), [3, 7]);
  for (const row of rows) {
    assert.equal(row.winner, row.role);
    assert.equal(row.loser, null);
  }
});

test('parallel branch containing a concurrent nested scope keeps instance payloads', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const log = join(dir, 'nested.jsonl');
  await writeFile(file, `<workflow>
    <scope name="outer" mode="parallel" join="all">
      <scope name="jobs" trigger="finite" trigger-config='{"events":[11,22]}' runs="2" concurrency="2">
        <step name="work" executor="code"><![CDATA[export default (wf) => {
          const fs = process.getBuiltinModule("fs");
          const payload = wf.trigger().payload;
          fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ payload, id: wf.trigger().id }) + "\\n");
          return payload;
        }]]></step>
        <output>wf.getReturn("work")</output>
      </scope>
      <step name="other" executor="code">export default () => "side"</step>
    </scope>
  </workflow>`);
  await runWorkflow(file, [], { triggers, maxWorkers: 4 });
  const rows = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((row) => row.payload).sort((a, b) => a - b), [11, 22]);
});

test('concurrent parents sharing the same child definition keep separate outputs', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const log = join(dir, 'parents.jsonl');
  await writeFile(file, `<workflow trigger="finite" trigger-config='{"events":[5,9]}' runs="2" concurrency="2">
    <step name="role" executor="code">export default (wf) => wf.trigger().payload</step>
    <scope name="child" trigger="finite" trigger-config='{"events":[1]}' runs="1">
      <step name="work" executor="code"><![CDATA[export default (wf) => {
        const fs = process.getBuiltinModule("fs");
        const row = { parent: wf.getReturn("/role"), child: wf.trigger().payload };
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(row) + "\\n");
        return row.parent;
      }]]></step>
      <output>wf.getReturn("work")</output>
    </scope>
    <output>wf.getReturn("/child")</output>
  </workflow>`);
  await runWorkflow(file, [], { triggers, maxWorkers: 4 });
  const rows = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.parent).sort((a, b) => a - b), [5, 9]);
});

test('nested concurrency keeps distinct trigger events at each layer', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const log = join(dir, 'layers.jsonl');
  await writeFile(file, `<workflow trigger="finite" trigger-config='{"events":[100,200]}' runs="2" concurrency="2">
    <scope name="inner" trigger="finite" trigger-config='{"events":[1,2]}' runs="2" concurrency="2">
      <step name="work" executor="code"><![CDATA[export default (wf) => {
        const fs = process.getBuiltinModule("fs");
          const row = { inner: wf.trigger().payload, id: wf.trigger().id };
          fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(row) + "\\n");
          return wf.trigger().payload;
      }]]></step>
      <output>wf.getReturn("work")</output>
    </scope>
  </workflow>`);
  await runWorkflow(file, [], { triggers, maxWorkers: 4 });
  const rows = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 4);
  for (const row of rows) assert.equal([1, 2].includes(row.inner), true);
  assert.equal(new Set(rows.map((row) => row.id)).size, 4);
});

test('timeout during a pending provider wait fails without unlocking the wait', async () => {
  const { registry, state } = hangRegistry();
  const { file } = await writeWorkflow(`<workflow trigger="hang-once" runs="unlimited" concurrency="2" timeout="80">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return wf.trigger().payload;
    }]]></step>
  </workflow>`);
  await assert.rejects(() => withTimeout(runWorkflow(file, [], { triggers: registry, maxWorkers: 2 }), 3000), /time/i);
  assert.equal(state.aborted >= 1, true);
  assert.equal(state.dispose, 1);
});

test('exit scope while waiting for an instance slot stops admission', async () => {
  const registry = createTestTriggerRegistry();
  const state = { nextCalls: 0, aborted: 0, dispose: 0 };
  registry.register({
    type: 'burst',
    continuous: true,
    validateConfig() {},
    async open() {
      let count = 0;
      return {
        async next(signal) {
          state.nextCalls += 1;
          count += 1;
          if (count <= 8) return { id: `e${count}`, type: 'burst', timestamp: 't', payload: count };
          return await new Promise((_, reject) => {
            const onAbort = () => {
              state.aborted += 1;
              reject(signal.reason ?? new Error('aborted'));
            };
            if (signal?.aborted) return onAbort();
            signal?.addEventListener('abort', onAbort, { once: true });
          });
        },
        async stop() {},
        async dispose() { state.dispose += 1; },
      };
    },
  });
  const { file } = await writeWorkflow(`<workflow trigger="burst" runs="unlimited" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return wf.trigger().payload;
    }]]></step>
    <exit>wf.trigger().payload === 1</exit>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  const result = await withTimeout(runWorkflow(file, [], { triggers: registry, maxWorkers: 2 }));
  assert.equal([1, 2].includes(result), true);
  assert.equal(state.nextCalls < 8, true);
  assert.equal(state.dispose, 1);
});

test('worker state read inside a parallel branch participates in instance commit', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const readerReady = join(dir, 'worker-ready');
  const writerDone = join(dir, 'worker-wrote');
  const writerCommitted = join(dir, 'worker-committed');
  await writeFile(file, `<workflow>
    <step name="seed" executor="code">export default (wf) => { wf.setState("x", 0); wf.setState("y", 0); return 1; }</step>
    <scope name="jobs" trigger="finite" trigger-config='{"events":[1,2]}' runs="2" concurrency="2">
      <step name="role" executor="code">export default (wf) => wf.trigger().payload</step>
      <scope name="tasks" mode="parallel" join="all">
        <step name="reader" executor="code"><![CDATA[export default async (wf) => {
          const fs = process.getBuiltinModule("fs");
          if (wf.getReturn("/jobs/role") !== 1) return 0;
          const x = wf.getState("x");
          fs.writeFileSync(${JSON.stringify(readerReady)}, "1");
          const start = Date.now();
          while (!fs.existsSync(${JSON.stringify(writerDone)})) {
            if (Date.now() - start > 4000) throw new Error("writer barrier");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          wf.setState("y", x);
          const committedStart = Date.now();
          while (!fs.existsSync(${JSON.stringify(writerCommitted)})) {
            if (Date.now() - committedStart > 4000) throw new Error("writer commit barrier");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          return x;
        }]]></step>
        <step name="writer" executor="code"><![CDATA[export default async (wf) => {
          const fs = process.getBuiltinModule("fs");
          if (wf.getReturn("/jobs/role") !== 2) return 0;
          const start = Date.now();
          while (!fs.existsSync(${JSON.stringify(readerReady)})) {
            if (Date.now() - start > 4000) throw new Error("reader barrier");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          wf.setState("x", 1);
          fs.writeFileSync(${JSON.stringify(writerDone)}, "1");
          return 1;
        }]]></step>
      </scope>
    </scope>
  </workflow>`);
  await assert.rejects(() => runWorkflow(file, [], {
    triggers,
    maxWorkers: 4,
    subscribe: (event) => {
      if (event.type === 'container-instance-end' && event.payload.definitionPath === '/jobs' && event.payload.outcome === 'succeeded') {
        writeFile(writerCommitted, '1');
      }
    },
  }), /State conflict on '.*x'/);
});

test('isolated nested state exports output without leaking writes', async () => {
  const { file } = await writeWorkflow(`<workflow trigger="finite" trigger-config='{"events":[1]}' runs="1" concurrency="2">
    <step name="seed" executor="code">export default (wf) => { wf.setState("secret", 4); return 4; }</step>
    <scope name="box" isolated="true">
      <step name="hide" executor="code">export default (wf) => { wf.setState("secret", 9); return wf.getState("secret"); }</step>
      <output>wf.getReturn("hide")</output>
    </scope>
    <output>JSON.stringify({ exported: wf.getReturn("/box"), secret: wf.getState("secret") ?? null })</output>
  </workflow>`);
  assert.equal(await runWorkflow(file, [], { triggers, maxWorkers: 2 }), '{"exported":9,"secret":4}');
});

test('race loser worker mutations are discarded', async () => {
  const { file } = await writeWorkflow(`<workflow>
    <scope name="tasks" mode="parallel" join="race">
      <step name="fast" executor="code">export default (wf) => { wf.setState("winner", 1); return 1; }</step>
      <step name="slow" executor="code"><![CDATA[export default async (wf) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        wf.setState("loser", 1);
        return 2;
      }]]></step>
      <output>JSON.stringify({ winner: wf.getState("winner") ?? null, loser: wf.getState("loser") ?? null })</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  assert.equal(await runWorkflow(file, [], { maxWorkers: 2 }), '{"winner":1,"loser":null}');
});

test('worker crash fails concurrent instances and leaves no live workers', async () => {
  const { file } = await writeWorkflow(`<workflow trigger="finite" trigger-config='{"events":[1,2]}' runs="2" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      if (wf.trigger().payload === 1) process.kill(process.pid, "SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 40));
      return wf.trigger().payload;
    }]]></step>
  </workflow>`);
  const live = new Set();
  await assert.rejects(() => runWorkflow(file, [], {
    triggers,
    maxWorkers: 2,
    subscribe: (event) => {
      if (event.type === 'worker-ready' && event.workerId) live.add(event.workerId);
      if ((event.type === 'worker-closed' || event.type === 'worker-terminated') && event.workerId) live.delete(event.workerId);
    },
  }));
  assert.equal(live.size, 0);
});

test('maxWorkers=1 still completes nested parallel work inside concurrent instances', async () => {
  const { file } = await writeWorkflow(`<workflow trigger="finite" trigger-config='{"events":[1,2]}' runs="2" concurrency="2">
    <step name="role" executor="code">export default (wf) => wf.trigger().payload</step>
    <scope name="tasks" mode="parallel" join="all">
      <step name="left" executor="code">export default (wf) => wf.getReturn("/role")</step>
      <step name="right" executor="code">export default (wf) => wf.getReturn("/role") + 1</step>
      <output>[wf.getReturn("left"), wf.getReturn("right")]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  const result = await runWorkflow(file, [], { triggers, maxWorkers: 1 });
  assert.equal(result[0] + 1, result[1]);
});

test('exit scope during a nested concurrent trigger wait continues the outer flow', async () => {
  const { registry } = hangRegistry();
  const { file } = await writeWorkflow(`<workflow>
    <scope name="jobs" trigger="hang-once" runs="unlimited" concurrency="2">
      <step name="work" executor="code">export default (wf) => wf.trigger().payload</step>
      <exit>true</exit>
      <output>wf.getReturn("work")</output>
    </scope>
    <step name="after" executor="code">export default (wf) => wf.getReturn("/jobs")</step>
    <output>wf.getReturn("after")</output>
  </workflow>`);
  const started = Date.now();
  const result = await withTimeout(runWorkflow(file, [], { triggers: registry, maxWorkers: 2 }));
  assert.equal(result, 1);
  assert.equal(Date.now() - started < 2500, true);
});

test('repeated concurrent re-entry releases activations after each cycle', async () => {
  const events = new EventPublisher('cross-reentry');
  const runtime = new Runtime(
    new WorkflowContext([]),
    events,
    new ExecutorRegistry(),
    { evaluate: async () => 1 },
    undefined,
    undefined,
    undefined,
    createTestTriggerRegistry(),
  );
  await runtime.openRoot();
  await runtime.beginActivation('/', { path: '/', trigger: { type: 'cli', config: {} }, runs: 1 });
  await runtime.takeInstance('/', false);
  for (let index = 0; index < 100; index += 1) {
    await runtime.enterContainer('/box', false);
    await runtime.beginActivation('/box', {
      path: '/box',
      trigger: { type: 'immediate', config: {} },
      runs: 2,
      concurrency: 2,
    });
    await runtime.runInstances('/box', false, async () => { await Promise.resolve(); });
    await runtime.leaveContainer('/box');
    const snap = runtime.scheduler.inspectRetention();
    assert.equal(snap.retainedActivations, 0);
    assert.equal(snap.summaries <= 2, true);
    assert.equal(snap.leases, 1);
  }
  await runtime.finishInstance('/');
  await runtime.finishContainers('succeeded');
  assert.equal(runtime.scheduler.inspectRetention().activeActivations, 0);
  await events.close();
});
