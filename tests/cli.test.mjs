import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parseEventLog, projectEvents, replayRunEvents } from '../dist/events/replay.js';

const cli = resolve('dist/cli.js');

function observed(snapshot) {
  const { history, ...rest } = snapshot;
  return rest;
}

function invoke(args, cwd, timeout = 20000) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd, timeout });
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function logs(dir) {
  if (!(await exists(join(dir, '.workflow')))) return [];
  return (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('validate does not prepare resources or write a run log', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-validate-'));
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow><step name="n" executor="code">export default () => 1</step></workflow>`);
  const run = invoke(['validate', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Valid XML\/XSD:/);
  assert.equal(await exists(join(dir, '.workflow')), false);
});

test('build writes only the program path to stdout and does not execute cells', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-build-'));
  const marker = join(dir, 'ran');
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow><step name="n" executor="code"><![CDATA[export default () => { process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "ran"); return 1; }]]></step></workflow>`);
  const run = invoke(['build', file], dir);
  assert.equal(run.status, 0, run.stderr);
  const program = run.stdout.trim();
  assert.equal(program.endsWith('workflow.mjs'), true);
  assert.equal(run.stdout, `${program}\n`);
  await access(program);
  assert.equal(await exists(marker), false);
  assert.deepEqual(await logs(dir), []);
  const source = await readFile(program, 'utf8');
  assert.match(source, /programIdentity/);
  assert.match(source, /runtimeAbi/);
});

test('exec builds and executes, and alias run uses the latest source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-exec-'));
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow><step name="n" executor="code">export default () => 1</step></workflow>`);
  const first = invoke(['exec', file], dir);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, '1\n');
  const alias = invoke(['alias', 'hello', file], dir);
  assert.equal(alias.status, 0, alias.stderr);
  await writeFile(file, `<workflow><step name="n" executor="code">export default () => 2</step></workflow>`);
  const ran = invoke(['run', 'hello'], dir);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, '2\n');
});

test('unchanged cells reuse artifacts and a valid program cache keeps its source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-cache-'));
  const file = join(dir, 'flow.xml');
  await writeFile(file, `<workflow>
    <step name="a" executor="code">export default () => 1</step>
    <step name="b" executor="code">export default () => 2</step>
  </workflow>`);
  const first = invoke(['build', file], dir);
  assert.equal(first.status, 0, first.stderr);
  const program = first.stdout.trim();
  const beforeProgram = await stat(program);
  const envRoot = join(dir, '.workflow', 'environments');
  const envName = (await readdir(envRoot))[0];
  const artifacts = join(envRoot, envName, 'artifacts');
  const names = (await readdir(artifacts)).filter((name) => name.endsWith('.mjs'));
  const before = Object.fromEntries(await Promise.all(names.map(async (name) => [name, (await stat(join(artifacts, name))).mtimeMs])));
  const second = invoke(['build', file], dir);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), program);
  assert.equal((await stat(program)).mtimeMs, beforeProgram.mtimeMs);
  await writeFile(file, `<workflow>
    <step name="a" executor="code">export default () => 1</step>
    <step name="b" executor="code">export default () => 3</step>
  </workflow>`);
  const edited = invoke(['build', file], dir);
  assert.equal(edited.status, 0, edited.stderr);
  assert.notEqual(edited.stdout.trim(), program);
  const kept = names.find((name) => before[name]);
  const after = Object.fromEntries(await Promise.all(names.map(async (name) => [name, (await stat(join(artifacts, name))).mtimeMs])));
  assert.equal(Object.values(after).some((mtime, index) => mtime === before[names[index]]), true);
  assert.ok(kept);
});

test('generated javascript runs after the xml is removed and incompatible programs fail', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-direct-'));
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow><step name="n" executor="code">export default () => 7</step></workflow>`);
  const built = invoke(['build', file], dir);
  assert.equal(built.status, 0, built.stderr);
  const program = built.stdout.trim();
  await rm(file);
  const direct = spawnSync(process.execPath, [program], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, '7\n');
  const source = await readFile(program, 'utf8');
  await writeFile(program, source.replace(/"runtimeAbi":"[^"]+"/, '"runtimeAbi":"0"'));
  const incompatible = spawnSync(process.execPath, [program], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.notEqual(incompatible.status, 0);
  assert.match(incompatible.stderr, /incompatible/);
});

test('public api can subscribe before the first event and status shows unrun nodes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-api-'));
  const file = join(dir, 'flow.xml');
  await writeFile(file, `<workflow>
    <step name="keep" executor="code">export default () => 1</step>
    <exit>true</exit>
    <step name="skip" executor="code">export default () => 2</step>
  </workflow>`);
  const script = `
    import { buildWorkflowFile, executeBuiltProgram } from ${JSON.stringify(resolve('dist/app.js'))};
    const seen = [];
    let handle;
    const product = await buildWorkflowFile(${JSON.stringify(file)});
    const result = await executeBuiltProgram(product, [], {
      subscribe(event) { seen.push(event.type); },
      onReady(ready) {
        handle = ready;
        ready.subscribe((event) => { seen.push(event.type); });
      },
    });
    process.stdout.write(JSON.stringify({
      result,
      runId: handle.runId,
      logPath: handle.logPath,
      first: seen[0],
      snapshot: handle.getRunSnapshot(),
    }));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.equal(output.result, 1);
  assert.equal(output.runId.length > 0, true);
  assert.equal(output.first, 'run-start');
  const replayed = await replayRunEvents(output.logPath);
  assert.deepEqual(observed(replayed), observed(output.snapshot));
  assert.equal(replayed.history.mode, 'full');
  assert.equal(output.snapshot.history.mode, 'bounded');
  assert.equal(output.snapshot.nodes.find((node) => node.nodeId === '/keep').status, 'succeeded');
  assert.equal(output.snapshot.nodes.find((node) => node.nodeId === '/skip').status, 'not-run');
  const status = invoke(['status', output.logPath], dir);
  assert.equal(status.status, 0, status.stderr);
  const snapshot = JSON.parse(status.stdout);
  assert.equal(snapshot.observed, true);
  assert.equal(snapshot.nodes.find((node) => node.nodeId === '/skip').status, 'not-run');
  const text = await readFile(output.logPath, 'utf8');
  assert.deepEqual(projectEvents(parseEventLog(text)), replayed);
});

test('cancellation cleans the worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-cancel-'));
  const file = join(dir, 'hang.xml');
  await writeFile(file, `<workflow><step name="hang" executor="code"><![CDATA[export default () => new Promise(() => { setInterval(() => {}, 1000); })]]></step></workflow>`);
  const child = spawn(process.execPath, [cli, 'exec', file], { cwd: dir, stdio: 'ignore' });
  const started = Date.now();
  let pid;
  while (Date.now() - started < 15000) {
    const names = await logs(dir);
    for (const name of names) {
      const text = await readFile(join(dir, '.workflow', name), 'utf8');
      const ready = text.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((event) => event.type === 'worker-ready');
      if (ready?.payload?.pid) pid = ready.payload.pid;
    }
    if (pid) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(typeof pid, 'number');
  child.kill('SIGINT');
  await new Promise((resolve) => child.on('close', resolve));
  assert.equal(alive(pid), false);
});

test('direct execution verifies artifact presence, content hash, and environment identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-artifact-'));
  const marker = join(dir, 'ran');
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow><step name="n" executor="code"><![CDATA[export default () => { process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "ran"); return 7; }]]></step></workflow>`);
  const built = invoke(['build', file], dir);
  assert.equal(built.status, 0, built.stderr);
  const program = built.stdout.trim();
  const envRoot = join(dir, '.workflow', 'environments');
  const envName = (await readdir(envRoot))[0];
  const artifacts = join(envRoot, envName, 'artifacts');
  const artifact = (await readdir(artifacts)).find((name) => name.endsWith('.mjs'));
  const artifactPath = join(artifacts, artifact);
  const original = await readFile(artifactPath, 'utf8');

  const ok = spawnSync(process.execPath, [program], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '7\n');
  await rm(marker);

  await rm(artifactPath);
  const missing = spawnSync(process.execPath, [program], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /missing/);
  assert.equal(await exists(marker), false);

  await writeFile(artifactPath, `${original}\n// tampered\n`);
  const tampered = spawnSync(process.execPath, [program], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /content hash/);
  assert.equal(await exists(marker), false);

  await writeFile(artifactPath, original);
  const readyPath = join(envRoot, envName, '.ready.json');
  const ready = JSON.parse(await readFile(readyPath, 'utf8'));
  ready.resolvedIdentity = '0'.repeat(64);
  await writeFile(readyPath, `${JSON.stringify(ready)}\n`);
  const incompatible = spawnSync(process.execPath, [program], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.notEqual(incompatible.status, 0);
  assert.match(incompatible.stderr, /identity/);
  assert.equal(await exists(marker), false);
});

test('concurrent alias processes keep every recorded name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-alias-race-'));
  const names = ['one', 'two', 'three', 'four'];
  for (const name of names) {
    await writeFile(join(dir, `${name}.xml`), `<workflow><step name="n" executor="code">export default () => "${name}"</step></workflow>`);
  }
  await Promise.all(names.map((name) => new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cli, 'alias', name, `${name}.xml`], { cwd: dir, stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`alias ${name} exited ${code}`));
    });
  })));
  const saved = JSON.parse(await readFile(join(dir, 'orcell.commands.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), [...names].sort());
  for (const name of names) assert.equal(saved[name], `${name}.xml`);
});

test('runWorkflow composes build and execute', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-runwf-'));
  const file = join(dir, 'hello.xml');
  await writeFile(file, `<workflow><step name="n" executor="code">export default () => 4</step></workflow>`);
  const script = `
    import { runWorkflow } from ${JSON.stringify(resolve('dist/app.js'))};
    const result = await runWorkflow(${JSON.stringify(file)});
    process.stdout.write(String(result));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '4');
});
