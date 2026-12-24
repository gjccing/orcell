import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorkflow } from '../dist/app.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';
import { parseEventLog } from '../dist/events/replay.js';
import { readdir, readFile } from 'node:fs/promises';

const triggers = createTestTriggerRegistry();

async function writeWorkflow(xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-final-'));
  const file = join(dir, 'workflow.xml');
  await writeFile(file, xml);
  return { dir, file };
}

test('state conflict publishes one failed terminal event and keeps the earlier commit', async () => {
  const { dir, file } = await writeWorkflow(`<workflow trigger="finite" trigger-config='{"events":[1,2]}' runs="2" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default async (wf) => {
      const seen = wf.getState("shared") ?? 0;
      await new Promise((resolve) => setTimeout(resolve, 30));
      wf.setState("shared", seen + wf.trigger().payload);
      return wf.trigger().payload;
    }]]></step>
  </workflow>`);
  const events = [];
  const previous = process.cwd();
  process.chdir(dir);
  try {
    await assert.rejects(
      () => runWorkflow(file, [], {
        triggers,
        maxWorkers: 2,
        subscribe: (event) => events.push(event),
      }),
      /State conflict/,
    );
  } finally {
    process.chdir(previous);
  }
  const ends = events.filter((event) => event.type === 'container-instance-end' && event.payload.definitionPath === '/');
  assert.equal(ends.length, 2);
  assert.equal(new Set(ends.map((event) => event.payload.containerInstanceId)).size, 2);
  assert.equal(ends.filter((event) => event.payload.outcome === 'succeeded').length, 1);
  assert.equal(ends.filter((event) => event.payload.outcome === 'failed').length, 1);
  const activation = events.filter((event) => event.type === 'container-activation-end' && event.payload.definitionPath === '/');
  assert.equal(activation.at(-1)?.payload.outcome, 'failed');

  const logs = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
  assert.equal(logs.length >= 1, true);
  const replayEnds = parseEventLog(await readFile(join(dir, '.workflow', logs[0]), 'utf8'))
    .filter((event) => event.type === 'container-instance-end' && event.payload.definitionPath === '/');
  assert.deepEqual(
    replayEnds.map((event) => event.payload.outcome).sort(),
    ends.map((event) => event.payload.outcome).sort(),
  );
});

test('same path activations publish output independently', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const log = join(dir, 'out.txt');
  await writeFile(file, `<workflow runs="2">
    <scope name="jobs" trigger="finite" trigger-config='{"events":[1,2]}' runs="2" concurrency="2">
      <step name="work" executor="code"><![CDATA[export default async (wf) => {
        await new Promise((resolve) => setTimeout(resolve, wf.trigger().payload === 1 ? 30 : 5));
        return wf.trigger().payload;
      }]]></step>
      <output>wf.getReturn("work")</output>
    </scope>
    <step name="mark" executor="code"><![CDATA[export default (wf) => {
      const fs = process.getBuiltinModule("fs");
      fs.appendFileSync(${JSON.stringify(log)}, String(wf.getReturn("/jobs")) + ",");
      return wf.getReturn("/jobs");
    }]]></step>
  </workflow>`);
  await runWorkflow(file, [], { triggers, maxWorkers: 2 });
  assert.equal(await readFile(log, 'utf8'), '2,2,');
});
