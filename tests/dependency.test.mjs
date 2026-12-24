import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorkflow } from '../dist/app.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { commitInstanceContext } from '../dist/runtime/instances.js';
import { mergeWrites } from '../dist/runtime/parallel.js';
import { StateConflictError } from '../dist/runtime/errors.js';
import { replayStateReads } from '../dist/runtime/operations.js';

const triggers = createTestTriggerRegistry();

async function writeWorkflow(xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-dep-'));
  const file = join(dir, 'workflow.xml');
  await writeFile(file, xml);
  return { dir, file };
}

test('fork inherits read tracking and keeps an independent read set', () => {
  const parent = new WorkflowContext([]);
  parent.setState('x', 0);
  parent.enableReadTracking();
  const child = parent.fork();
  child.getState('x');
  assert.deepEqual([...child.recordedReads()], ['\0x']);
  assert.deepEqual([...parent.recordedReads()], []);
  const nested = child.fork();
  nested.getState('x');
  assert.deepEqual([...nested.recordedReads()], ['\0x']);
  assert.deepEqual([...child.recordedReads()], ['\0x']);
});

test('branch reads merge into the parent instance and detect a later write conflict', () => {
  const parent = new WorkflowContext([]);
  parent.setState('x', 0);
  parent.setState('y', 0);
  const base = parent.snapshotVersions();

  const reader = parent.fork();
  reader.enableReadTracking();
  const branch = reader.fork();
  branch.setState('y', branch.getState('x'));
  mergeWrites(reader, [{ context: branch }]);
  assert.equal(reader.recordedReads().has('\0x'), true);

  const writer = parent.fork();
  writer.enableReadTracking();
  writer.setState('x', 1);
  commitInstanceContext(parent, { owner: 'B', context: writer, base, isolated: false });

  assert.throws(
    () => commitInstanceContext(parent, { owner: 'A', context: reader, base, isolated: false }),
    (error) => error instanceof StateConflictError && error.key === 'x',
  );
  assert.equal(parent.getState('x'), 1);
  assert.equal(parent.getState('y'), 0);
});

test('race loser reads are not merged into the parent', () => {
  const parent = new WorkflowContext([]);
  parent.setState('x', 0);
  parent.enableReadTracking();
  const winner = parent.fork();
  winner.setState('y', 1);
  const loser = parent.fork();
  loser.getState('x');
  parent.applyWrites(winner.recordedWrites());
  parent.absorbReturns(winner);
  parent.absorbReads(winner);
  assert.equal(parent.recordedReads().has('\0x'), false);
  parent.setState('x', 2);
  assert.equal(parent.getState('x'), 2);
});

test('isolated private writes do not become parent conflicts', () => {
  const parent = new WorkflowContext([]);
  parent.setState('x', 1);
  const isolated = parent.fork();
  isolated.enableReadTracking();
  isolated.enterIsolation(['box']);
  isolated.sealIsolation();
  isolated.setState('x', 9, ['box']);
  isolated.leaveIsolation(['box']);
  const base = parent.snapshotVersions();
  commitInstanceContext(parent, { owner: 'iso', context: isolated, base, isolated: true });
  assert.equal(parent.getState('x'), 1);
});

test('worker and expression reads are replayed only after validation', () => {
  const wf = new WorkflowContext([]);
  wf.setState('x', 4);
  wf.enableReadTracking();
  replayStateReads(wf, [{ method: 'getState', key: 'x', value: 4 }], []);
  assert.equal(wf.recordedReads().has('\0x'), true);
  assert.throws(() => replayStateReads(wf, [{ method: 'setState', key: 'x' }], [], false), /state write/);
  assert.throws(() => replayStateReads(wf, [{ method: 'eval', key: 'x' }], []), /not allowed/);
  assert.throws(() => replayStateReads(wf, 'nope', []), /array/);
});

test('concurrent branch read conflicts with another instance write', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const readerReady = join(dir, 'reader-ready');
  const writerDone = join(dir, 'writer-done');
  const writerCommitted = join(dir, 'writer-committed');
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

test('expression state reads participate in concurrent conflict detection', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const readerReady = join(dir, 'expr-ready');
  const writerDone = join(dir, 'expr-wrote');
  const writerCommitted = join(dir, 'expr-committed');
  await writeFile(file, `<workflow>
    <step name="seed" executor="code">export default (wf) => { wf.setState("x", 0); return 1; }</step>
    <scope name="jobs" trigger="finite" trigger-config='{"events":[1,2]}' runs="2" concurrency="2">
      <step name="gate" executor="code"><![CDATA[export default async (wf) => {
        const fs = process.getBuiltinModule("fs");
        const wait = async (path, label) => {
          const start = Date.now();
          while (!fs.existsSync(path)) {
            if (Date.now() - start > 4000) throw new Error(label);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        if (wf.trigger().payload === 1) {
          fs.writeFileSync(${JSON.stringify(readerReady)}, "1");
          await wait(${JSON.stringify(writerCommitted)}, "writer commit barrier");
          return 1;
        }
        await wait(${JSON.stringify(readerReady)}, "reader barrier");
        wf.setState("x", 1);
        fs.writeFileSync(${JSON.stringify(writerDone)}, "1");
        return 2;
      }]]></step>
      <output>wf.getState("x")</output>
    </scope>
  </workflow>`);
  const writerIds = new Set();
  await assert.rejects(() => runWorkflow(file, [], {
    triggers,
    maxWorkers: 4,
    subscribe: (event) => {
      if (event.type === 'container-instance-start' && event.payload.definitionPath === '/jobs') {
        writerIds.add(event.payload.containerInstanceId);
      }
      if (event.type === 'container-instance-end' && event.payload.definitionPath === '/jobs' && event.payload.outcome === 'succeeded') {
        writeFile(writerCommitted, '1');
      }
    },
  }), /State conflict on '.*x'/);
});

test('unrelated keys do not conflict and failed joins do not publish reads', async () => {
  const parent = new WorkflowContext([]);
  parent.setState('x', 0);
  parent.setState('z', 0);
  const base = parent.snapshotVersions();
  const left = parent.fork();
  left.enableReadTracking();
  left.getState('x');
  left.setState('z', 1);
  const right = parent.fork();
  right.enableReadTracking();
  right.setState('x', 1);
  commitInstanceContext(parent, { owner: 'R', context: right, base, isolated: false });
  assert.throws(
    () => commitInstanceContext(parent, { owner: 'L', context: left, base, isolated: false }),
    StateConflictError,
  );

  const clean = new WorkflowContext([]);
  clean.setState('a', 0);
  clean.setState('b', 0);
  const cleanBase = clean.snapshotVersions();
  const one = clean.fork();
  one.enableReadTracking();
  one.getState('a');
  one.setState('b', 1);
  const two = clean.fork();
  two.enableReadTracking();
  two.setState('c', 1);
  commitInstanceContext(clean, { owner: 'two', context: two, base: cleanBase, isolated: false });
  commitInstanceContext(clean, { owner: 'one', context: one, base: cleanBase, isolated: false });
  assert.equal(clean.getState('a'), 0);
  assert.equal(clean.getState('b'), 1);
  assert.equal(clean.getState('c'), 1);
});
