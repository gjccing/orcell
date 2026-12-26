import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createNodeWorker } from '../dist/adapters/node/worker.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { WorkerManager } from '../dist/workers/manager.js';
import { runWorkflow } from '../dist/app.js';

const cli = resolve('dist/cli.js');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function size(path) {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

async function environment() {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-term-'));
  const env = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
  return { dir, env };
}

function request(path, name, extra = {}) {
  return {
    artifact: { id: name, kind: extra.kind ?? 'code', path },
    kind: extra.kind ?? 'code',
    snapshot: { scopes: [], states: [{}], returns: {}, args: [], inputs: {} },
    identity: { kind: extra.kind ?? 'code', name, scopes: [], invocationId: name },
    timeoutMs: extra.timeoutMs ?? 5000,
  };
}

async function withManager(env, options, run) {
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, options);
  try {
    return await run(manager);
  } finally {
    await manager.close();
  }
}

function assertReleased(manager) {
  const inspection = manager.inspect();
  assert.equal(inspection.busyCount, 0);
  assert.equal(inspection.queuedCount, 0);
  assert.equal(inspection.activeExecutionEnvironments, 0);
  assert.equal(inspection.drainingExecutionEnvironments, 0);
  assert.equal(inspection.workers.every((item) => !item.assignmentId && !item.requestId), true);
}

test('permanent interval threads stop before each invocation returns', async () => {
  const { dir, env } = await environment();
  const ticks = join(dir, 'ticks');
  const artifact = join(dir, 'tick.mjs');
  await writeFile(artifact, `import { appendFileSync } from "node:fs";
export default () => {
  setInterval(() => {
    appendFileSync(${JSON.stringify(ticks)}, ".");
  }, 20);
  return 1;
};
`);
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1 });
  const controller = new AbortController();
  const beforeAbort = getEventListeners(controller.signal, 'abort').length;
  let pid;
  for (let index = 0; index < 8; index += 1) {
    const response = await manager.invoke(request(artifact, 'tick'), controller.signal);
    assert.equal(response.result, 1);
    assertReleased(manager);
    pid = manager.inspect().workers[0]?.pid;
    assert.equal(typeof pid, 'number');
    assert.equal(alive(pid), true);
    assert.equal(manager.inspect().peakExecutionEnvironments <= 1, true);
  }
  const frozen = await size(ticks);
  await new Promise((resolveWait) => setTimeout(resolveWait, 120));
  assert.equal(await size(ticks), frozen);
  assertReleased(manager);
  assert.equal(getEventListeners(controller.signal, 'abort').length, beforeAbort);
  assert.equal(manager.inspect().workers[0]?.pid, pid);
  const next = await manager.invoke(request(artifact, 'tick'));
  assert.equal(next.result, 1);
  assert.equal(manager.inspect().workers[0]?.pid, pid);
  await manager.close();
  assert.equal(alive(pid), false);
});

test('delayed file writes and stdout do not continue after invocation completion', async () => {
  const { dir, env } = await environment();
  const unexpected = join(dir, 'unexpected.txt');
  const artifact = join(dir, 'late.mjs');
  await writeFile(artifact, `import { writeFileSync } from "node:fs";
export default () => {
  setTimeout(() => {
    writeFileSync(${JSON.stringify(unexpected)}, "late");
    console.log("late-stdout");
  }, 500);
  return "done";
};
`);
  const output = [];
  const manager = new WorkerManager(() => createNodeWorker(env, (item) => output.push(item.text)), undefined, { maxWorkers: 1 });
  const response = await manager.invoke(request(artifact, 'late'));
  assert.equal(response.result, 'done');
  assertReleased(manager);
  const pid = manager.inspect().workers[0]?.pid;
  await new Promise((resolveWait) => setTimeout(resolveWait, 600));
  assert.equal(existsSync(unexpected), false);
  assert.equal(output.join('').includes('late-stdout'), false);
  const reuse = join(dir, 'ok.mjs');
  await writeFile(reuse, 'export default () => 2;\n');
  assert.equal((await manager.invoke(request(reuse, 'ok'))).result, 2);
  assert.equal(manager.inspect().workers[0]?.pid, pid);
  await manager.close();
});

test('background handles and late mutations stop with the invocation thread', async () => {
  const { dir, env } = await environment();
  const writes = join(dir, 'writes');
  const artifact = join(dir, 'handles.mjs');
  await writeFile(artifact, `import { appendFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { MessageChannel } from "node:worker_threads";
export default (wf) => {
  const write = () => appendFileSync(${JSON.stringify(writes)}, ".");
  setTimeout(write, 15);
  setInterval(write, 15);
  const recurseTimeout = () => setTimeout(() => { write(); recurseTimeout(); }, 15);
  const recurseImmediate = () => setImmediate(() => { write(); recurseImmediate(); });
  recurseTimeout();
  recurseImmediate();
  setTimeout(() => { write(); wf.setState("late", 1); console.log("late-log"); console.error("late-err"); }, 20);
  const channel = new MessageChannel();
  channel.port1.on("message", write);
  channel.port1.postMessage("keep");
  const emitter = new EventEmitter();
  emitter.on("tick", write);
  setTimeout(() => emitter.emit("tick"), 15);
  process.nextTick(() => { throw new Error("late-async"); });
  return 1;
};
`);
  const output = [];
  const manager = new WorkerManager(() => createNodeWorker(env, (item) => output.push(item.text)), undefined, { maxWorkers: 1 });
  try {
    const response = await manager.invoke(request(artifact, 'handles'));
    assert.equal(response.result, 1);
    assert.equal(response.changes.late, undefined);
    assertReleased(manager);
    const frozen = await size(writes);
    await new Promise((resolveWait) => setTimeout(resolveWait, 80));
    assert.equal(await size(writes), frozen);
    assert.equal(output.join('').includes('late-log'), false);
    assert.equal(output.join('').includes('late-err'), false);
  } finally {
    await manager.close();
  }
});

test('lifecycle races finalize once and keep timeout classification', async () => {
  const { dir, env } = await environment();
  const ok = join(dir, 'ok.mjs');
  const hang = join(dir, 'hang.mjs');
  const crash = join(dir, 'crash.mjs');
  const boom = join(dir, 'boom.mjs');
  await writeFile(ok, 'export default () => 1;\n');
  await writeFile(hang, 'export default () => new Promise(() => { setInterval(() => {}, 1000); });\n');
  await writeFile(crash, 'export default () => process.exit(1);\n');
  await writeFile(boom, 'export default () => { throw new Error("boom"); };\n');
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    assert.equal((await manager.invoke(request(ok, 'ok'))).result, 1);
    assertReleased(manager);

    const controller = new AbortController();
    const cancelled = manager.invoke(request(hang, 'hang'), controller.signal);
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(() => cancelled, /cancel/i);
    assertReleased(manager);

    await assert.rejects(() => manager.invoke(request(hang, 'hang', { timeoutMs: 40 })), /timed out/);
    assertReleased(manager);
    assert.equal((await manager.invoke(request(ok, 'ok'))).result, 1);

    const lateCancel = new AbortController();
    const pending = manager.invoke(request(ok, 'ok'), lateCancel.signal);
    lateCancel.abort();
    const late = await pending.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    if (!late.ok) assert.match(String(late.error), /cancel/i);
    else assert.equal(late.value.result, 1);
    assertReleased(manager);

    const failed = await manager.invoke(request(boom, 'boom'));
    assert.equal(failed.ok, false);
    assert.match(failed.error.message, /boom/);
    assertReleased(manager);

    await assert.rejects(() => manager.invoke(request(crash, 'crash')), /exited unexpectedly|Worker/);
    assert.equal((await manager.invoke(request(ok, 'ok'))).result, 1);
    assertReleased(manager);
  });
});

test('close during cleanup and concurrent close leave no supervisor', async () => {
  const { dir, env } = await environment();
  const artifact = join(dir, 'tick.mjs');
  const ticks = join(dir, 'ticks');
  await writeFile(artifact, `import { appendFileSync } from "node:fs";
export default () => {
  setInterval(() => appendFileSync(${JSON.stringify(ticks)}, "."), 20);
  return 1;
};
`);
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1 });
  const running = manager.invoke(request(artifact, 'tick'));
  const first = manager.close();
  const second = manager.close();
  await Promise.allSettled([running, first, second]);
  assert.equal(manager.inspect().workerCount, 0);
  assert.equal(manager.inspect().activeExecutionEnvironments, 0);
  assert.equal(manager.inspect().drainingExecutionEnvironments, 0);
  const frozen = await size(ticks);
  await new Promise((resolveWait) => setTimeout(resolveWait, 80));
  assert.equal(await size(ticks), frozen);
});

test('capacity holds until cleanup and peak live threads stay within maxWorkers', async () => {
  const { dir, env } = await environment();
  const ticks = join(dir, 'ticks');
  const artifact = join(dir, 'tick.mjs');
  await writeFile(artifact, `import { appendFileSync } from "node:fs";
export default () => {
  setInterval(() => appendFileSync(${JSON.stringify(ticks)}, "."), 20);
  return 1;
};
`);
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 2 });
  let peakLive = 0;
  const sample = setInterval(() => {
    const inspection = manager.inspect();
    peakLive = Math.max(peakLive, inspection.activeExecutionEnvironments + inspection.drainingExecutionEnvironments);
  }, 5);
  try {
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => manager.invoke(request(artifact, `tick-${index}`))));
    assert.deepEqual(results.map((item) => item.result), [1, 1, 1, 1, 1, 1]);
    assert.equal(peakLive <= 2, true);
    assert.equal(manager.inspect().peakWorkers <= 2, true);
    assertReleased(manager);
    const frozen = await size(ticks);
    await new Promise((resolveWait) => setTimeout(resolveWait, 80));
    assert.equal(await size(ticks), frozen);
  } finally {
    clearInterval(sample);
    await manager.close();
  }

  const serial = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1, maxQueue: 8 });
  const first = serial.invoke(request(artifact, 'one'));
  const second = serial.invoke(request(artifact, 'two'));
  const third = serial.invoke(request(artifact, 'three'));
  const done = await Promise.all([first, second, third]);
  assert.deepEqual(done.map((item) => item.result), [1, 1, 1]);
  assert.equal(serial.inspect().peakWorkers <= 1, true);
  assert.equal(serial.inspect().peakExecutionEnvironments <= 1, true);
  assertReleased(serial);
  await serial.close();
});

test('waiting assignment cancellation and recycle during acquisition stay bounded', async () => {
  const { dir, env } = await environment();
  const slow = join(dir, 'slow.mjs');
  await writeFile(slow, 'export default async () => { await new Promise((resolve) => setTimeout(resolve, 40)); return 1; };\n');
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 1, maxInvocations: 1 });
  const first = manager.invoke(request(slow, 'slow'));
  const controller = new AbortController();
  const waiting = manager.acquire(controller.signal);
  while (manager.inspect().queuedCount < 1) await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  controller.abort();
  await assert.rejects(() => waiting, /cancel/i);
  assert.equal((await first).result, 1);
  const second = manager.invoke(request(slow, 'slow'));
  const third = manager.invoke(request(slow, 'slow'));
  assert.deepEqual((await Promise.all([second, third])).map((item) => item.result), [1, 1]);
  assert.equal(manager.inspect().recycleCount >= 1, true);
  assert.equal(manager.inspect().peakWorkers <= 1, true);
  await manager.close();
});

test('race losers do not keep writing after the winner completes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-term-race-'));
  const ticks = join(dir, 'ticks');
  const file = join(dir, 'race.xml');
  await writeFile(file, `<workflow>
    <scope name="tasks" mode="parallel" join="race">
      <step name="slow" executor="code"><![CDATA[export default async () => {
        const fs = process.getBuiltinModule("fs");
        setInterval(() => fs.appendFileSync(${JSON.stringify(ticks)}, "."), 20);
        await new Promise((resolve) => setTimeout(resolve, 400));
        return "slow";
      }]]></step>
      <step name="fast" executor="code">export default () => "fast"</step>
      <output>[wf.getReturn("fast") ?? null, wf.getReturn("slow") ?? null]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(file, [], { maxWorkers: 2 }), ['fast', null]);
  const frozen = await size(ticks);
  await new Promise((resolveWait) => setTimeout(resolveWait, 120));
  assert.equal(await size(ticks), frozen);

  const generated = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(generated.status, 0, generated.stderr);
});

test('result, timeout, cancellation, and disconnect races keep one terminal outcome', async () => {
  const { dir, env } = await environment();
  const ok = join(dir, 'ok.mjs');
  const hang = join(dir, 'hang.mjs');
  const tick = join(dir, 'tick.mjs');
  const ticks = join(dir, 'ticks');
  await writeFile(ok, 'export default () => 1;\n');
  await writeFile(hang, 'export default () => new Promise(() => { setInterval(() => {}, 1000); });\n');
  await writeFile(tick, `import { appendFileSync } from "node:fs";
export default () => {
  setInterval(() => appendFileSync(${JSON.stringify(ticks)}, "."), 20);
  return 1;
};
`);
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    const timeoutRace = manager.invoke(request(ok, 'ok', { timeoutMs: 30 }));
    const timeoutOutcome = await timeoutRace.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    if (timeoutOutcome.ok) assert.equal(timeoutOutcome.value.result, 1);
    else assert.match(String(timeoutOutcome.error), /timed out/);
    assert.equal((await manager.invoke(request(ok, 'ok'))).result, 1);
    assertReleased(manager);

    const controller = new AbortController();
    const cancelRace = manager.invoke(request(tick, 'tick'), controller.signal);
    queueMicrotask(() => controller.abort());
    const cancelOutcome = await cancelRace.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    if (!cancelOutcome.ok) assert.match(String(cancelOutcome.error), /cancel/i);
    else assert.equal(cancelOutcome.value.result, 1);
    assert.equal((await manager.invoke(request(ok, 'ok'))).result, 1);
    assertReleased(manager);

    const running = manager.invoke(request(tick, 'tick'));
    const pid = await (async () => {
      while (!manager.inspect().workers[0]?.pid) await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      return manager.inspect().workers[0].pid;
    })();
    process.kill(pid, 'SIGKILL');
    await running.then((value) => {
      assert.equal(value.result, 1);
    }, (error) => {
      assert.match(String(error), /exited unexpectedly|IPC|Worker|closed|cancel/i);
    });
    assert.equal((await manager.invoke(request(ok, 'ok'))).result, 1);
    assertReleased(manager);
    const frozen = await size(ticks);
    await new Promise((resolveWait) => setTimeout(resolveWait, 80));
    assert.equal(await size(ticks), frozen);
  });
});

test('maxWorkers=4 bounds live threads when invocation count exceeds capacity', async () => {
  const { dir, env } = await environment();
  const artifact = join(dir, 'tick.mjs');
  const ticks = join(dir, 'ticks');
  await writeFile(artifact, `import { appendFileSync } from "node:fs";
export default async () => {
  setInterval(() => appendFileSync(${JSON.stringify(ticks)}, "."), 20);
  await new Promise((resolve) => setTimeout(resolve, 15));
  return 1;
};
`);
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, { maxWorkers: 4 });
  let peakLive = 0;
  const sample = setInterval(() => {
    const inspection = manager.inspect();
    peakLive = Math.max(peakLive, inspection.activeExecutionEnvironments + inspection.drainingExecutionEnvironments);
  }, 5);
  try {
    const results = await Promise.all(Array.from({ length: 10 }, (_, index) => manager.invoke(request(artifact, `job-${index}`))));
    assert.equal(results.every((item) => item.result === 1), true);
    assert.equal(peakLive <= 4, true);
    assert.equal(manager.inspect().peakWorkers <= 4, true);
    assertReleased(manager);
    const frozen = await size(ticks);
    await new Promise((resolveWait) => setTimeout(resolveWait, 80));
    assert.equal(await size(ticks), frozen);
  } finally {
    clearInterval(sample);
    await manager.close();
  }
});

test('supervisor replacement after crash still isolates later interval work', async () => {
  const { dir, env } = await environment();
  const crash = join(dir, 'crash.mjs');
  const ticks = join(dir, 'ticks');
  const tick = join(dir, 'tick.mjs');
  await writeFile(crash, 'export default () => process.exit(1);\n');
  await writeFile(tick, `import { appendFileSync } from "node:fs";
export default () => {
  setInterval(() => appendFileSync(${JSON.stringify(ticks)}, "."), 20);
  return 1;
};
`);
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    await assert.rejects(() => manager.invoke(request(crash, 'crash')), /exited unexpectedly|Worker/);
    assert.equal((await manager.invoke(request(tick, 'tick'))).result, 1);
    assertReleased(manager);
    const frozen = await size(ticks);
    await new Promise((resolveWait) => setTimeout(resolveWait, 80));
    assert.equal(await size(ticks), frozen);
  });
});
