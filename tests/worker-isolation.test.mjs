import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createNodeWorker } from '../dist/adapters/node/worker.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { WorkerManager } from '../dist/workers/manager.js';
import { runWorkflow } from '../dist/app.js';

const cli = resolve('dist/cli.js');

function snapshot(state = {}, extra = {}) {
  return { scopes: [], states: [{ ...state }], returns: {}, args: [], inputs: {}, ...extra };
}

function request(path, name, extra = {}) {
  return {
    artifact: { id: name, kind: extra.kind ?? 'code', path },
    kind: extra.kind ?? 'code',
    snapshot: extra.snapshot ?? snapshot(extra.state ?? {}),
    identity: { kind: extra.kind ?? 'code', name, scopes: [], invocationId: name },
    timeoutMs: extra.timeoutMs ?? 5000,
  };
}

async function environment() {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-iso-'));
  const env = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
  return { dir, env };
}

async function writeArtifact(dir, name, source) {
  const path = join(dir, name);
  await writeFile(path, source);
  return path;
}

async function withManager(env, options, run) {
  const manager = new WorkerManager(() => createNodeWorker(env), undefined, options);
  try {
    return await run(manager);
  } finally {
    await manager.close();
  }
}

test('repeated invocations do not share nested ESM or global state', async () => {
  const { dir, env } = await environment();
  await writeArtifact(dir, 'nested.mjs', 'export let n = 0;\nexport function add() { return ++n; }\n');
  const sample = await writeArtifact(dir, 'sample.mjs', `import { add } from "./nested.mjs";
export default () => {
  const previous = globalThis.mark ?? 0;
  globalThis.mark = previous + 1;
  return { nested: add(), previous, pid: process.pid };
};
`);
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    const first = await manager.invoke(request(sample, 'sample'));
    const second = await manager.invoke(request(sample, 'sample'));
    assert.deepEqual({ nested: first.result.nested, previous: first.result.previous }, { nested: 1, previous: 0 });
    assert.deepEqual({ nested: second.result.nested, previous: second.result.previous }, { nested: 1, previous: 0 });
    assert.equal(first.result.pid, second.result.pid);
    assert.equal(manager.inspect().createdCount, 1);
  });
});

test('top-level, nested, and multi-level ESM state stay invocation-local', async () => {
  const { dir, env } = await environment();
  await writeArtifact(dir, 'leaf.mjs', 'export let leaf = 0;\nexport function bumpLeaf() { return ++leaf; }\n');
  await writeArtifact(dir, 'mid.mjs', 'import { bumpLeaf } from "./leaf.mjs";\nexport let mid = 0;\nexport function bumpMid() { mid += 1; return { mid, leaf: bumpLeaf() }; }\n');
  const artifact = await writeArtifact(dir, 'top.mjs', 'import { bumpMid } from "./mid.mjs";\nlet top = 0;\nexport default () => ({ top: ++top, ...bumpMid() });\n');
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    const first = await manager.invoke(request(artifact, 'top'));
    const second = await manager.invoke(request(artifact, 'top'));
    assert.deepEqual(first.result, { top: 1, mid: 1, leaf: 1 });
    assert.deepEqual(second.result, { top: 1, mid: 1, leaf: 1 });
  });
});

test('CommonJS cache and shared dependencies do not leak across artifacts', async () => {
  const { dir, env } = await environment();
  await writeArtifact(dir, 'shared.cjs', 'exports.n = 0;\nexports.add = () => ++exports.n;\n');
  const left = await writeArtifact(dir, 'left.mjs', `import { createRequire } from "node:module";
const shared = createRequire(import.meta.url)("./shared.cjs");
export default () => shared.add();
`);
  const right = await writeArtifact(dir, 'right.mjs', `import { createRequire } from "node:module";
const shared = createRequire(import.meta.url)("./shared.cjs");
export default () => shared.add();
`);
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    assert.equal((await manager.invoke(request(left, 'left'))).result, 1);
    assert.equal((await manager.invoke(request(right, 'right'))).result, 1);
    assert.equal((await manager.invoke(request(left, 'left'))).result, 1);
  });
});

test('global objects, prototypes, env, and listeners stay invocation-local', async () => {
  const { dir, env } = await environment();
  const mutate = await writeArtifact(dir, 'mutate.mjs', `export default () => {
  globalThis.box = { n: 1 };
  Array.prototype.orcellMark = 1;
  process.env.ORCELL_ISO_MARK = "mutated";
  process.on("orcell-iso", () => {});
  let cwd = "unchanged";
  try { process.chdir("/"); cwd = "changed"; } catch { cwd = process.cwd(); }
  return { cwd, listeners: process.listenerCount("orcell-iso") };
};
`);
  const read = await writeArtifact(dir, 'read.mjs', `export default () => ({
  box: globalThis.box ?? null,
  proto: Array.prototype.orcellMark ?? null,
  env: process.env.ORCELL_ISO_MARK ?? null,
  listeners: process.listenerCount("orcell-iso"),
  cwd: process.cwd(),
});
`);
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    const mutated = await manager.invoke(request(mutate, 'mutate'));
    assert.equal(mutated.ok, true);
    const next = await manager.invoke(request(read, 'read'));
    assert.equal(next.result.box, null);
    assert.equal(next.result.proto, null);
    assert.equal(next.result.env, null);
    assert.equal(next.result.listeners, 0);
    assert.equal(next.result.cwd, mutated.result.cwd);
  });
});

test('background timers, listeners, and late mutations do not affect the next invocation', async () => {
  const { dir, env } = await environment();
  const background = await writeArtifact(dir, 'background.mjs', `import { EventEmitter } from "node:events";
export default (wf) => {
  const emitter = new EventEmitter();
  emitter.on("tick", () => { globalThis.late = 1; wf.setState("late", 1); });
  setTimeout(() => emitter.emit("tick"), 30);
  setInterval(() => { globalThis.interval = (globalThis.interval ?? 0) + 1; }, 10);
  Promise.resolve().then(() => { globalThis.micro = 1; });
  return { seen: globalThis.late ?? 0, interval: globalThis.interval ?? 0 };
};
`);
  const read = await writeArtifact(dir, 'clean.mjs', `export default (wf) => ({
  late: globalThis.late ?? 0,
  interval: globalThis.interval ?? 0,
  micro: globalThis.micro ?? 0,
  state: wf.getState("late") ?? null,
});
`);
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    const first = await manager.invoke(request(background, 'background'));
    assert.deepEqual(first.result, { seen: 0, interval: 0 });
    assert.equal(first.changes.late, undefined);
    assert.equal(manager.inspect().activeExecutionEnvironments, 0);
    assert.equal(manager.inspect().drainingExecutionEnvironments, 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await manager.invoke(request(read, 'clean', { state: {} }));
    assert.deepEqual(second.result, { late: 0, interval: 0, micro: 0, state: null });
  });
});

test('failed, timed-out, cancelled, and crashed invocations do not poison the next one', async () => {
  const { dir, env } = await environment();
  const fail = await writeArtifact(dir, 'fail.mjs', 'globalThis.failed = 1;\nexport default () => { throw new Error("boom"); };\n');
  const hang = await writeArtifact(dir, 'hang.mjs', 'globalThis.hung = 1;\nexport default () => new Promise(() => { setInterval(() => {}, 1000); });\n');
  const crash = await writeArtifact(dir, 'crash.mjs', 'export default () => process.exit(1);\n');
  const reject = await writeArtifact(dir, 'reject.mjs', 'export default async () => { Promise.reject(new Error("unhandled")); await new Promise((resolve) => setTimeout(resolve, 20)); return 1; };\n');
  const ok = await writeArtifact(dir, 'ok.mjs', 'export default () => ({ failed: globalThis.failed ?? 0, hung: globalThis.hung ?? 0 });\n');
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    assert.equal((await manager.invoke(request(fail, 'fail'))).ok, false);
    assert.deepEqual((await manager.invoke(request(ok, 'ok'))).result, { failed: 0, hung: 0 });
    await assert.rejects(() => manager.invoke(request(hang, 'hang', { timeoutMs: 150 })), /timed out/);
    assert.deepEqual((await manager.invoke(request(ok, 'ok'))).result, { failed: 0, hung: 0 });
    const controller = new AbortController();
    const running = manager.invoke(request(hang, 'hang', { timeoutMs: 5000 }), controller.signal);
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(() => running, /cancel/i);
    assert.deepEqual((await manager.invoke(request(ok, 'ok'))).result, { failed: 0, hung: 0 });
    await assert.rejects(() => manager.invoke(request(crash, 'crash')), /exited unexpectedly|Worker/);
    assert.deepEqual((await manager.invoke(request(ok, 'ok'))).result, { failed: 0, hung: 0 });
    const rejected = await manager.invoke(request(reject, 'reject'));
    assert.equal(rejected.ok, false);
    assert.deepEqual((await manager.invoke(request(ok, 'ok'))).result, { failed: 0, hung: 0 });
    assert.equal(manager.inspect().workerCount <= 1, true);
    assert.equal(manager.inspect().activeExecutionEnvironments, 0);
  });
});

test('retry attempts receive a fresh execution environment', async () => {
  const { dir, env } = await environment();
  await writeArtifact(dir, 'nested.mjs', 'export let n = 0;\nexport function add() { return ++n; }\n');
  const artifact = await writeArtifact(dir, 'retry.mjs', `import { add } from "./nested.mjs";
export default () => {
  const nested = add();
  if (!globalThis.retried) {
    globalThis.retried = true;
    throw new Error("again");
  }
  return { nested, retried: globalThis.retried ?? false };
};
`);
  const reader = await writeArtifact(dir, 'retry-read.mjs', `import { add } from "./nested.mjs";
export default () => ({ nested: add(), retried: globalThis.retried ?? false });
`);
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    const failed = await manager.invoke(request(artifact, 'retry'));
    assert.equal(failed.ok, false);
    const retried = await manager.invoke(request(reader, 'retry-read'));
    assert.deepEqual(retried.result, { nested: 1, retried: false });
  });

  const workflowDir = await mkdtemp(join(tmpdir(), 'orcell-iso-retry-'));
  const counter = join(workflowDir, 'attempts.txt');
  const file = join(workflowDir, 'retry.xml');
  await writeFile(file, `<workflow>
    <step name="work" executor="code" retry="1"><![CDATA[
      export default () => {
        const fs = process.getBuiltinModule("fs");
        const path = ${JSON.stringify(counter)};
        const n = fs.existsSync(path) ? Number(fs.readFileSync(path, "utf8")) : 0;
        fs.writeFileSync(path, String(n + 1));
        if (n === 0) {
          globalThis.retried = true;
          throw new Error("again");
        }
        return globalThis.retried ?? false;
      }
    ]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: workflowDir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'false');
});

test('concurrent and parallel invocations keep private state and respect capacity', async () => {
  const { dir, env } = await environment();
  await writeArtifact(dir, 'nested.mjs', 'export let n = 0;\nexport function add() { return ++n; }\n');
  const sample = await writeArtifact(dir, 'sample.mjs', `import { add } from "./nested.mjs";
export default async () => {
  const previous = globalThis.mark ?? 0;
  globalThis.mark = previous + 1;
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { nested: add(), previous };
};
`);
  await withManager(env, { maxWorkers: 2 }, async (manager) => {
    const results = await Promise.all([
      manager.invoke(request(sample, 'a')),
      manager.invoke(request(sample, 'b')),
      manager.invoke(request(sample, 'c')),
    ]);
    for (const item of results) assert.deepEqual(item.result, { nested: 1, previous: 0 });
    assert.equal(manager.inspect().peakWorkers <= 2, true);
    assert.equal(manager.inspect().activeExecutionEnvironments <= 2, true);
  });

  const workflowDir = await mkdtemp(join(tmpdir(), 'orcell-iso-flow-'));
  const parallel = join(workflowDir, 'parallel.xml');
  await writeFile(parallel, `<workflow>
    <scope name="tasks" mode="parallel">
      <step name="left" executor="code"><![CDATA[export default () => { globalThis.side = "left"; return globalThis.side; }]]></step>
      <step name="right" executor="code"><![CDATA[export default () => globalThis.side ?? "clean"]]></step>
    </scope>
    <step name="after" executor="code"><![CDATA[export default () => globalThis.side ?? "clean"]]></step>
    <output>[wf.getReturn("/tasks/left"), wf.getReturn("/tasks/right"), wf.getReturn("after")]</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(parallel, [], { maxWorkers: 2 }), ['left', 'clean', 'clean']);

  const limited = join(workflowDir, 'limited.xml');
  await writeFile(limited, `<workflow>
    <scope name="tasks" mode="parallel">
      <step name="a" executor="code">export default async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return 1; }</step>
      <step name="b" executor="code">export default async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return 2; }</step>
      <step name="c" executor="code">export default async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return 3; }</step>
    </scope>
    <output>[wf.getReturn("/tasks/a"), wf.getReturn("/tasks/b"), wf.getReturn("/tasks/c")]</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(limited, [], { maxWorkers: 1 }), [1, 2, 3]);
});

test('concurrent instances and race losers do not share invocation state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-iso-conc-'));
  const concurrent = join(dir, 'concurrent.xml');
  await writeFile(concurrent, `<workflow trigger="finite" trigger-config='{"events":[1,2]}' runs="2" concurrency="2">
    <step name="work" executor="code"><![CDATA[export default (wf) => {
      const previous = globalThis.mark ?? 0;
      globalThis.mark = wf.trigger().payload;
      return { payload: wf.trigger().payload, previous };
    }]]></step>
    <output>wf.getReturn("work")</output>
  </workflow>`);
  const { createTestTriggerRegistry } = await import('../dist/triggers/defaults.js');
  const concurrentResult = await runWorkflow(concurrent, [], { triggers: createTestTriggerRegistry(), maxWorkers: 2 });
  assert.equal(concurrentResult.previous, 0);

  const race = join(dir, 'race.xml');
  await writeFile(race, `<workflow>
    <scope name="tasks" mode="parallel" join="race">
      <step name="slow" executor="code"><![CDATA[export default async () => {
        globalThis.loser = 1;
        await new Promise((resolve) => setTimeout(resolve, 80));
        return "slow";
      }]]></step>
      <step name="fast" executor="code">export default () => "fast"</step>
    </scope>
    <step name="after" executor="code">export default () => globalThis.loser ?? 0</step>
    <output>wf.getReturn("after")</output>
  </workflow>`);
  assert.equal(await runWorkflow(race, [], { maxWorkers: 1 }), 0);

  const nested = join(dir, 'nested.xml');
  await writeFile(nested, `<workflow trigger="finite" trigger-config='{"events":[1,2]}' runs="2" concurrency="2">
    <scope name="tasks" mode="parallel">
      <step name="left" executor="code"><![CDATA[export default () => { globalThis.side = 1; return globalThis.side; }]]></step>
      <step name="right" executor="code">export default () => globalThis.side ?? 0</step>
    </scope>
    <output>wf.getReturn("/tasks/right")</output>
  </workflow>`);
  assert.equal(await runWorkflow(nested, [], { triggers: createTestTriggerRegistry(), maxWorkers: 2 }), 0);
});

test('trigger events and snapshots stay invocation-local', async () => {
  const { dir, env } = await environment();
  const artifact = await writeArtifact(dir, 'trigger.mjs', `export default (wf) => {
    const event = wf.trigger();
    globalThis.seen = event?.payload ?? null;
    return { payload: event?.payload ?? null, previous: globalThis.previous ?? null };
  };
  `);
  await withManager(env, { maxWorkers: 1 }, async (manager) => {
    const first = await manager.invoke(request(artifact, 'trigger', {
      snapshot: snapshot({}, { trigger: { id: 'a', type: 'cli', timestamp: '2026-01-01T00:00:00.000Z', payload: 1 } }),
    }));
    const second = await manager.invoke(request(artifact, 'trigger', {
      snapshot: snapshot({}, { trigger: { id: 'b', type: 'cli', timestamp: '2026-01-01T00:00:00.000Z', payload: 2 } }),
    }));
    assert.deepEqual(first.result, { payload: 1, previous: null });
    assert.deepEqual(second.result, { payload: 2, previous: null });
  });
});
