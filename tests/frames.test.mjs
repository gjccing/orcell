import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorkflow } from '../dist/app.js';
import { createTestTriggerRegistry } from '../dist/triggers/defaults.js';

const triggers = createTestTriggerRegistry();

async function writeWorkflow(xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-frame-'));
  const file = join(dir, 'workflow.xml');
  await writeFile(file, xml);
  return { dir, file };
}

test('parallel branch does not shadow a nested concurrent instance trigger', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const log = join(dir, 'frames.jsonl');
  await writeFile(file, `<workflow>
    <scope name="outer" mode="parallel" join="all">
      <scope name="jobs" trigger="finite" trigger-config='{"events":[11,22]}' runs="2" concurrency="2">
        <step name="work" executor="code"><![CDATA[export default async (wf) => {
          const fs = process.getBuiltinModule("fs");
          const first = wf.trigger().payload;
          await new Promise((resolve) => setTimeout(resolve, 20));
          const second = wf.trigger().payload;
          fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ first, second }) + "\\n");
          return first;
        }]]></step>
        <output>wf.getReturn("work")</output>
      </scope>
      <step name="other" executor="code">export default (wf) => wf.trigger().payload</step>
    </scope>
  </workflow>`);
  await runWorkflow(file, [], { triggers, maxWorkers: 4 });
  const rows = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.first).sort((a, b) => a - b), [11, 22]);
  for (const row of rows) assert.equal(row.first, row.second);
});

test('concurrent parent keeps distinct nested parallel branch state', async () => {
  const { dir, file } = await writeWorkflow('<workflow></workflow>');
  const log = join(dir, 'nested.jsonl');
  await writeFile(file, `<workflow trigger="finite" trigger-config='{"events":[3,7]}' runs="2" concurrency="2">
    <step name="role" executor="code">export default (wf) => wf.trigger().payload</step>
    <scope name="tasks" mode="parallel" join="all">
      <step name="left" executor="code"><![CDATA[export default (wf) => {
        const fs = process.getBuiltinModule("fs");
        const payload = wf.getReturn("/role");
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(payload) + "\\n");
        return payload;
      }]]></step>
      <step name="right" executor="code">export default (wf) => wf.getReturn("/role")</step>
    </scope>
  </workflow>`);
  await runWorkflow(file, [], { triggers, maxWorkers: 4 });
  const rows = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.sort((a, b) => a - b), [3, 7]);
});
