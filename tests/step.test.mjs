import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
import { symlink } from 'node:fs/promises';
import { loadWorkflow, validateWorkflow } from '../dist/xml/workflow.js';
import { invokeStep } from '../dist/runtime/invoke.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { CancelledError, DEFAULT_STEP_TIMEOUT_MS, ExecutorError, TimeoutError } from '../dist/runtime/errors.js';
import { LlmExecutor } from '../dist/executors/llm.js';
import { buildWorkflowFile, executeBuiltProgram } from '../dist/app.js';

const cli = resolve('dist/cli.js');

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-step-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
}

function invoke(command, file, cwd) {
  return spawnSync(process.execPath, [cli, command, file], { encoding: 'utf8', timeout: 20000, cwd });
}

test('step parses in workflow and nested scopes with text, CDATA, and comments', async () => {
  const { file } = await writeWorkflow('nested.xml', `<workflow>
    <step name="root" executor="code">export default () => 1</step>
    <scope name="outer">
      <step name="ask" executor="llm" config='{"model":"cursor"}'><comment-start id="p"/>Keep <![CDATA[{{ wf.getReturn("/root") }}]]><comment-end id="p">not prompt</comment-end></step>
      <scope name="inner">
        <step name="deep" executor="code"><![CDATA[export default () => 3]]></step>
      </scope>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.equal(workflow.root.nodes[0].identity.path, '/root');
  assert.equal(workflow.root.nodes[1].nodes[0].content.includes('not prompt'), false);
  assert.match(workflow.root.nodes[1].nodes[0].content, /Keep \{\{ wf\.getReturn\("\/root"\) \}\}/);
  assert.equal(workflow.root.nodes[1].nodes[1].nodes[0].identity.path, '/outer/inner/deep');
  assert.equal(workflow.root.nodes[1].nodes[1].nodes[0].content, 'export default () => 3');
});

test('retired XML tags and attributes are rejected', async () => {
  const cases = [
    `<workflow><code name="n">export default () => 1</code></workflow>`,
    `<workflow><llm name="ask" model="cursor"><prompt>hello</prompt></llm></workflow>`,
    `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}'><prompt>hello</prompt></step></workflow>`,
    `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}'><output>{"type":"string"}</output></step></workflow>`,
    `<workflow><step name="ask" executor="llm" model="cursor">hello</step></workflow>`,
    `<workflow><step name="ask" executor="llm" key="AI_GATEWAY_API_KEY" config='{"model":"openai/gpt-4.1-mini"}'>hello</step></workflow>`,
  ];
  for (const xml of cases) {
    const { file } = await writeWorkflow('retired.xml', xml);
    await assert.rejects(() => validateWorkflow(file));
  }
});

test('unknown executors and illegal config or schema are rejected during validate', async () => {
  const cases = [
    [`<workflow><step name="n" executor="python">print(1)</step></workflow>`, /not supported/],
    [`<workflow><step name="n" executor="code" config="{">export default () => 1</step></workflow>`, /not valid JSON/],
    [`<workflow><step name="n" executor="code" config='["nope"]'>export default () => 1</step></workflow>`, /JSON object/],
    [`<workflow><step name="n" executor="code" config='{"executor":"code"}'>export default () => 1</step></workflow>`, /cannot set executor/],
    [`<workflow><step name="n" executor="code" config='{"timeout":1}'>export default () => 1</step></workflow>`, /does not support config field/],
    [`<workflow><step name="ask" executor="llm" config='{}'>hello</step></workflow>`, /config.model/],
    [`<workflow><step name="ask" executor="llm" config='{"model":"cursor","foo":1}'>hello</step></workflow>`, /does not support config field/],
    [`<workflow><step name="ask" executor="llm" config='{"model":"not a model"}'>hello</step></workflow>`, /not a supported LLM model/],
    [`<workflow><step name="ask" executor="llm" config='{"model":"openai/gpt-4.1-mini","temperature":3}'>hello</step></workflow>`, /temperature/],
    [`<workflow><step name="n" executor="code" output="{">export default () => 1</step></workflow>`, /not valid JSON/],
    [`<workflow><step name="n" executor="code" output='{"type":"not-a-type"}'>export default () => 1</step></workflow>`, /invalid output schema/],
  ];
  for (const [xml, pattern] of cases) {
    const { dir, file } = await writeWorkflow('invalid.xml', xml);
    await assert.rejects(() => validateWorkflow(file), pattern);
    const run = invoke('validate', file, dir);
    assert.notEqual(run.status, 0);
    await assert.rejects(() => readFile(join(dir, '.workflow', 'environments'), 'utf8'));
  }
});

test('code and LLM output validation run after execution', async () => {
  const code = await writeWorkflow('code-out.xml', `<workflow>
    <step name="n" executor="code" output='{"type":"string"}'>export default () => 3</step>
  </workflow>`);
  const codeRun = invoke('exec', code.file, code.dir);
  assert.notEqual(codeRun.status, 0);
  assert.match(codeRun.stderr, /does not match schema/);

  const fake = await fakeCli('ready');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' output='{"type":"object","required":["decision"]}'>judge</step></workflow>`);
  const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: fake.env });
  assert.notEqual(llmRun.status, 0);
});

test('code and LLM retry failed attempts without committing state', async () => {
  const code = await writeWorkflow('code-retry.xml', `<workflow>
    <step name="work" executor="code" retry="1"><![CDATA[
      export default (wf) => {
        const fs = process.getBuiltinModule("fs");
        const n = Number(fs.existsSync("tries") ? fs.readFileSync("tries", "utf8") : "0") + 1;
        fs.writeFileSync("tries", String(n));
        wf.setState("n", n);
        if (n < 2) throw new Error("again");
        return n;
      }
    ]]></step>
  </workflow>`);
  const codeRun = invoke('exec', code.file, code.dir);
  assert.equal(codeRun.status, 0, codeRun.stderr);
  assert.equal(codeRun.stdout, '2\n');
  assert.match(codeRun.stderr, /retry 1/);

  const fake = await fakeCli('json-retry');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' output='{"type":"object","properties":{"decision":{"type":"string"}},"required":["decision"]}' retry="2">judge</step></workflow>`);
  const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: fake.env });
  assert.equal(llmRun.status, 0, llmRun.stderr);
  assert.match(llmRun.stderr, /retry 1/);
});

test('timeout cancels the attempt, retries, and cleans resources', async () => {
  const code = await writeWorkflow('code-timeout.xml', `<workflow>
    <step name="work" executor="code" timeout="200" retry="1"><![CDATA[
      export default () => {
        const fs = process.getBuiltinModule("fs");
        const n = Number(fs.existsSync("tries") ? fs.readFileSync("tries", "utf8") : "0") + 1;
        fs.writeFileSync("tries", String(n));
        if (n < 2) return new Promise(() => { setInterval(() => {}, 1000); });
        return n;
      }
    ]]></step>
  </workflow>`);
  const codeRun = invoke('exec', code.file, code.dir);
  assert.equal(codeRun.status, 0, codeRun.stderr);
  assert.equal(codeRun.stdout, '2\n');
  assert.match(codeRun.stderr, /retry 1/);

  const fake = await fakeCli('hang-once');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' timeout="2000" retry="1">hello</step></workflow>`);
  const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: fake.env });
  assert.equal(llmRun.status, 0, llmRun.stderr);
  assert.equal(llmRun.stdout, 'cursor-ok\n');
});

test('run cancellation does not retry and failed attempts do not commit', async () => {
  const calls = [];
  const registry = new ExecutorRegistry();
  const controller = new AbortController();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute(_step, context) {
      calls.push(context.attempt);
      controller.abort();
      if (!context.signal.aborted) {
        await new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }));
      }
      return { value: 'late', changes: { n: 9 } };
    },
  });
  const wf = new WorkflowContext([]);
  const events = new EventPublisher('cancel-step');
  await assert.rejects(
    () => invokeStep({
      type: 'step',
      identity: { path: '/work', scopes: [], name: 'work', index: 0 },
      name: 'work',
      executor: 'fake',
      content: 'unused',
      config: { executor: 'fake' },
      static: false,
      retry: { retries: 2 },
      timeout: 5000,
    }, { wf, events, registry, signal: controller.signal }),
    (error) => error instanceof CancelledError,
  );
  assert.deepEqual(calls, [1]);
  assert.equal(wf.getState('n'), undefined);

  const timeoutCalls = [];
  const timeoutRegistry = new ExecutorRegistry();
  timeoutRegistry.register({
    kind: 'fake',
    validate() {},
    async execute(_step, context) {
      timeoutCalls.push(context.attempt);
      if (context.attempt === 1) {
        await new Promise((resolve, reject) => {
          if (context.signal.aborted) {
            reject(context.signal.reason ?? new TimeoutError());
            return;
          }
          const timer = setTimeout(() => resolve('late'), 1000);
          context.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(context.signal.reason ?? new TimeoutError());
          }, { once: true });
        });
        return { value: 'late', changes: { n: 1 } };
      }
      return { value: 'ok', changes: { n: 2 } };
    },
  });
  const timeoutWf = new WorkflowContext([]);
  const value = await invokeStep({
    type: 'step',
    identity: { path: '/slow', scopes: [], name: 'slow', index: 0 },
    name: 'slow',
    executor: 'fake',
    content: 'unused',
    config: { executor: 'fake' },
    static: false,
    retry: { retries: 1 },
    timeout: 50,
  }, { wf: timeoutWf, events: new EventPublisher('timeout-step'), registry: timeoutRegistry });
  assert.equal(value, 'ok');
  assert.deepEqual(timeoutCalls, [1, 2]);
  assert.equal(timeoutWf.getState('n'), 2);
});

test('omitted timeout uses the shared 120 second default for each attempt', async () => {
  const seen = [];
  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute(_step, context) {
      seen.push(context.timeoutMs);
      return { value: 'ok' };
    },
  });
  const value = await invokeStep({
    type: 'step',
    identity: { path: '/work', scopes: [], name: 'work', index: 0 },
    name: 'work',
    executor: 'fake',
    content: 'unused',
    config: { executor: 'fake' },
    static: false,
  }, { wf: new WorkflowContext([]), events: new EventPublisher('default-timeout'), registry });
  assert.equal(value, 'ok');
  assert.deepEqual(seen, [DEFAULT_STEP_TIMEOUT_MS]);
  assert.equal(DEFAULT_STEP_TIMEOUT_MS, 120_000);
});

test('timeout accepts 1 and 2147483647 and rejects values outside that range', async () => {
  for (const timeout of ['1', '2147483647']) {
    const { file } = await writeWorkflow('timeout-ok.xml', `<workflow><step name="n" executor="code" timeout="${timeout}">export default () => 1</step></workflow>`);
    const workflow = await loadWorkflow(file);
    assert.equal(workflow.root.nodes[0].timeout, Number(timeout));
  }
  for (const timeout of ['2147483648', '0', '-1', '1.5']) {
    const { dir, file } = await writeWorkflow('timeout-bad.xml', `<workflow><step name="n" executor="code" timeout="${timeout}">export default () => 1</step></workflow>`);
    await assert.rejects(() => validateWorkflow(file));
    const run = invoke('validate', file, dir);
    assert.notEqual(run.status, 0);
  }
  const registry = new ExecutorRegistry();
  let executed = 0;
  registry.register({
    kind: 'fake',
    validate() {},
    async execute() {
      executed += 1;
      return { value: 'ok' };
    },
  });
  for (const timeout of [0, -1, 1.5, 2147483648]) {
    await assert.rejects(
      () => invokeStep({
        type: 'step',
        identity: { path: '/n', scopes: [], name: 'n', index: 0 },
        name: 'n',
        executor: 'fake',
        content: 'unused',
        config: { executor: 'fake' },
        static: false,
        timeout,
      }, { wf: new WorkflowContext([]), events: new EventPublisher('bad-timeout'), registry }),
      /integer from 1 through 2147483647/,
    );
  }
  assert.equal(executed, 0);
});

test('a subscription CLI that ignores SIGTERM is force-killed and does not hang the workflow', async () => {
  const fake = await fakeCli('ignore-term');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' timeout="2000">hello</step></workflow>`);
  const started = Date.now();
  const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 15000, cwd: fake.dir, env: fake.env });
  assert.equal(llmRun.error, undefined, llmRun.error?.message);
  assert.notEqual(llmRun.status, 0, llmRun.stderr);
  assert.match(llmRun.stderr, /timed out after 2000ms/);
  assert.ok(Date.now() - started < 12000, llmRun.stderr);
  const pid = Number(await readFile(join(fake.dir, 'pid'), 'utf8'));
  assert.ok(pid > 0);
  assert.equal(alive(pid), false);
});

async function leftoverPid(dir) {
  try {
    return Number(await readFile(join(dir, 'pid'), 'utf8'));
  } catch {
    return undefined;
  }
}

function killPid(pid) {
  if (!pid) return;
  try { process.kill(pid, 'SIGKILL'); } catch { /* The leftover process may already be gone. */ }
}

test('a CLI parent that exits while a child holds stdout still times out and kills the leftover process', async () => {
  const fake = await fakeCli('leftover-stdout');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' timeout="2000" retry="1">hello</step></workflow>`);
  const started = Date.now();
  let pid;
  try {
    const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: fake.env });
    const elapsed = Date.now() - started;
    pid = await leftoverPid(fake.dir);
    assert.equal(llmRun.error, undefined, llmRun.error?.message);
    assert.notEqual(llmRun.status, 0, llmRun.stderr);
    assert.match(llmRun.stderr, /timed out after 2000ms/);
    assert.match(llmRun.stderr, /retry 1/);
    assert.ok(elapsed < 16000, `elapsed ${elapsed}ms: ${llmRun.stderr}`);
    assert.ok(pid > 0);
    assert.equal(alive(pid), false);
  } finally {
    killPid(pid ?? await leftoverPid(fake.dir));
  }
});

test('a CLI parent that exits while a child holds stderr still times out within the cleanup bound', async () => {
  const fake = await fakeCli('leftover-stderr');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' timeout="2000">hello</step></workflow>`);
  const started = Date.now();
  let pid;
  try {
    const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 15000, cwd: fake.dir, env: fake.env });
    const elapsed = Date.now() - started;
    pid = await leftoverPid(fake.dir);
    assert.equal(llmRun.error, undefined, llmRun.error?.message);
    assert.notEqual(llmRun.status, 0, llmRun.stderr);
    assert.match(llmRun.stderr, /timed out after 2000ms/);
    assert.ok(elapsed < 12000, `elapsed ${elapsed}ms: ${llmRun.stderr}`);
    assert.ok(pid > 0);
    assert.equal(alive(pid), false);
  } finally {
    killPid(pid ?? await leftoverPid(fake.dir));
  }
});

test('stdio close after SIGTERM does not treat a live process tree as terminated', async () => {
  const fake = await fakeCli('close-stdio-descendant');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' timeout="2000" retry="1">hello</step></workflow>`);
  const started = Date.now();
  let pid;
  try {
    const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: fake.env });
    const elapsed = Date.now() - started;
    pid = await leftoverPid(fake.dir);
    assert.equal(llmRun.error, undefined, llmRun.error?.message);
    assert.notEqual(llmRun.status, 0, llmRun.stderr);
    assert.ok(elapsed < 16000, `elapsed ${elapsed}ms: ${llmRun.stderr}`);
    assert.ok(pid > 0);
    assert.equal(alive(pid), false);
  } finally {
    killPid(pid ?? await leftoverPid(fake.dir));
  }
});

test('an unterminated leftover CLI process does not retry', async () => {
  const fake = await fakeCli('leftover-detached');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' timeout="2000" retry="2">hello</step></workflow>`);
  const started = Date.now();
  let pid;
  try {
    const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 15000, cwd: fake.dir, env: fake.env });
    const elapsed = Date.now() - started;
    pid = await leftoverPid(fake.dir);
    assert.equal(llmRun.error, undefined, llmRun.error?.message);
    assert.notEqual(llmRun.status, 0, llmRun.stderr);
    assert.match(llmRun.stderr, /did not terminate after SIGTERM and SIGKILL/);
    assert.doesNotMatch(llmRun.stderr, /retry /);
    assert.ok(elapsed < 12000, `elapsed ${elapsed}ms: ${llmRun.stderr}`);
    assert.ok(pid > 0);
  } finally {
    killPid(pid ?? await leftoverPid(fake.dir));
  }
});

test('a safely terminated prompt expression timeout still retries', async () => {
  const fake = await fakeCli('ready');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' timeout="2000" retry="1"><![CDATA[{{ (() => { const fs = process.getBuiltinModule("fs"); const n = Number(fs.existsSync("tries") ? fs.readFileSync("tries", "utf8") : "0") + 1; fs.writeFileSync("tries", String(n)); if (n < 2) { const start = Date.now(); while (Date.now() - start < 10000) {} } return "hello"; })() }}]]></step></workflow>`);
  const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: fake.env });
  assert.equal(llmRun.status, 0, llmRun.stderr);
  assert.equal(llmRun.stdout, 'not-json\n');
  assert.match(llmRun.stderr, /retry 1/);
});

test('prompt expression timeout with worker termination failure does not retry', async () => {
  const calls = [];
  const registry = new ExecutorRegistry();
  registry.register(new LlmExecutor({
    async evaluate(_expression, _wf, _scopes, call) {
      calls.push(call);
      await new Promise((_, reject) => {
        const fail = () => reject(new ExecutorError('Worker did not terminate: close failed', false));
        if (call?.signal?.aborted) fail();
        else call?.signal?.addEventListener('abort', fail, { once: true });
      });
    },
  }));
  const events = new EventPublisher('prompt-terminate');
  const published = [];
  events.subscribe((event) => published.push(event));
  await assert.rejects(
    () => invokeStep({
      type: 'step',
      identity: { path: '/ask', scopes: [], name: 'ask', index: 0 },
      name: 'ask',
      executor: 'llm',
      content: 'hello {{ hang }}',
      config: { executor: 'llm', model: 'cursor' },
      static: false,
      retry: { retries: 2 },
      timeout: 50,
    }, { wf: new WorkflowContext([]), events, registry }),
    /did not terminate/,
  );
  assert.equal(calls.length, 1);
  assert.equal(published.some((event) => event.type === 'retry'), false);
});

test('a normal subscription CLI run still collects output', async () => {
  const fake = await fakeCli('ok');
  const llm = join(fake.dir, 'llm.xml');
  await writeFile(llm, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}'>hello</step></workflow>`);
  const llmRun = spawnSync(process.execPath, [cli, 'exec', llm], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: fake.env });
  assert.equal(llmRun.status, 0, llmRun.stderr);
  assert.equal(llmRun.stdout, 'cursor-ok\n');
});

test('goto, exit, scope, and input keep their previous behavior', async () => {
  const { dir, file } = await writeWorkflow('control.xml', `<workflow>
    <input name="label">"kept"</input>
    <step name="inc" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    <goto target="/inc"><![CDATA[(wf.getState("n") ?? 0) < 2]]></goto>
    <scope name="box">
      <step name="keep" executor="code">export default (wf) => wf.input("label")</step>
      <exit>true</exit>
      <step name="skip" executor="code">export default () => { throw new Error("skipped") }</step>
    </scope>
    <step name="done" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/inc"), wf.getReturn("/box/keep"), wf.getReturn("/box/skip") ?? "missing"].join(",")]]></step>
  </workflow>`);
  const run = invoke('exec', file, dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '2,kept,missing\n');
});

test('build integrity and generated programs still run under Node.js', async () => {
  const { dir, file } = await writeWorkflow('build.xml', `<workflow>
    <step name="n" executor="code">export default () => 7</step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  assert.equal(product.runtimeAbi, '13');
  assert.equal(await executeBuiltProgram(product), 7);
  const direct = spawnSync(process.execPath, [product.programPath], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, '7\n');
});

async function fakeCli(mode) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-step-cli-'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const script = join(bin, 'fake-cli.mjs');
  const log = join(dir, 'log');
  const tries = join(dir, 'tries');
  const pidFile = join(dir, 'pid');
  await writeFile(script, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, args.map((arg) => JSON.stringify(arg)).join(' ') + '\\n');
if (args[0] === 'status') {
  process.stdout.write(JSON.stringify({ isAuthenticated: true }));
  process.exit(0);
}
if (args.includes('--print')) {
  const prompt = args.at(-1);
  const mode = process.env.ORCELL_FAKE_MODE;
  if (mode === 'ignore-term') {
    process.on('SIGTERM', () => {});
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 1000);
  } else if (mode === 'close-stdio-descendant') {
    const child = spawn(process.execPath, ['-e', 'import { closeSync } from "node:fs"; process.on("SIGTERM", () => { try { closeSync(1); } catch {} try { closeSync(2); } catch {} }); setInterval(() => {}, 1000);'], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    process.on('SIGTERM', () => process.exit(0));
    setInterval(() => {}, 1000);
  } else if (mode === 'leftover-stdout' || mode === 'leftover-stderr' || mode === 'leftover-detached') {
    const stdio = mode === 'leftover-stderr' ? ['ignore', 'ignore', 'inherit'] : ['ignore', 'inherit', 'inherit'];
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: mode === 'leftover-detached',
      stdio,
    });
    if (mode === 'leftover-detached') child.unref();
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    process.exit(0);
  } else if (mode === 'hang-once') {
    const n = Number(existsSync(${JSON.stringify(tries)}) ? readFileSync(${JSON.stringify(tries)}, 'utf8') : '0') + 1;
    writeFileSync(${JSON.stringify(tries)}, String(n));
    if (n < 2) {
      setInterval(() => {}, 1000);
    } else {
      process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'cursor-ok' }));
      process.exit(0);
    }
  } else {
    let text = 'cursor-ok';
    if (mode === 'json-retry') {
      const n = Number(existsSync(${JSON.stringify(tries)}) ? readFileSync(${JSON.stringify(tries)}, 'utf8') : '0') + 1;
      writeFileSync(${JSON.stringify(tries)}, String(n));
      text = n < 2 ? 'Still thinking.' : '{"decision":"yes"}';
    }
    if (mode === 'ready') text = 'not-json';
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: text }));
    process.exit(0);
  }
}
`);
  await chmod(script, 0o755);
  await symlink(script, join(bin, 'agent'));
  return {
    dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ORCELL_FAKE_MODE: mode },
  };
}
