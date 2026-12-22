import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NodeArtifactBuilder } from '../dist/adapters/node/artifacts.js';
import { buildWorkflow } from '../dist/builder/builder.js';
import { loadOrGenerateProgram } from '../dist/generator/cache.js';
import { JavaScriptProgramGenerator } from '../dist/generator/javascript.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { loadWorkflow } from '../dist/xml/workflow.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { sha256 } from '../dist/resources/identity.js';

const cli = resolve('dist/cli.js');

async function prepared(dir, workflow) {
  const environment = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources(workflow.environment));
  const build = await buildWorkflow(workflow, environment, new NodeArtifactBuilder(environment), join(dir, '.workflow'));
  return { environment, build };
}

test('code generator does not execute cells and emits a program without an interpreter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-'));
  const marker = join(dir, 'ran');
  const workflowPath = join(dir, 'flow.xml');
  await writeFile(workflowPath, `<workflow>
    <step name="touch" executor="code"><![CDATA[export default () => { process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); return 1; }]]></step>
  </workflow>`);
  const workflow = await loadWorkflow(workflowPath);
  const { environment, build } = await prepared(dir, workflow);
  const program = new JavaScriptProgramGenerator().generate({
    workflow, build, environment, workflowPath, version: null,
  });
  assert.match(program.source, /switch \(pc\)/);
  assert.match(program.source, /runtime\.invokeStep/);
  assert.doesNotMatch(program.source, /function schedule|scheduledWorkflow|for \(const node of/);
  await assert.rejects(() => access(marker));
  const programPath = join(dir, 'workflow.mjs');
  await writeFile(programPath, program.source);
  const checked = spawnSync(process.execPath, ['--check', programPath], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
});

test('input priority, backward goto, and exit all keep the previous execution order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-order-'));
  const file = join(dir, 'order.xml');
  await writeFile(file, `<workflow>
    <step name="inc" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
    <goto target="/inc"><![CDATA[(wf.getState("n") ?? 0) < 3]]></goto>
    <input name="label">"first"</input>
    <scope name="box">
      <step name="keep" executor="code"><![CDATA[export default (wf) => wf.input("label") + wf.getReturn("/inc")]]></step>
      <exit stop="all">true</exit>
      <step name="skip" executor="code">export default () => { throw new Error("inner") }</step>
    </scope>
    <step name="after" executor="code">export default () => { throw new Error("after") }</step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'first3\n');
});

test('generated programs keep LLM prompt, model, retry, and output contract', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-llm-'));
  const workflowPath = join(dir, 'llm.xml');
  await writeFile(workflowPath, `<workflow>
    <step name="ask" executor="llm" config='{"model":"openai/gpt-4.1-mini"}' output='{"type":"string"}' retry="2">hello {{ wf.getState("n") }}</step>
  </workflow>`);
  const workflow = await loadWorkflow(workflowPath);
  const { environment, build } = await prepared(dir, workflow);
  const program = new JavaScriptProgramGenerator().generate({
    workflow, build, environment, workflowPath, version: null,
  });
  assert.match(program.source, /runtime\.invokeStep/);
  assert.match(program.source, /"executor":"llm"/);
  assert.match(program.source, /openai\/gpt-4.1-mini/);
  assert.match(program.source, /hello \{\{ wf\.getState\(\\"n\\"\) \}\}/);
  assert.match(program.source, /"retries":2/);
  assert.match(program.source, /"type":"string"/);
  assert.doesNotMatch(program.source, /function schedule|workflow\.nodes/);
});

test('changing one cell does not reinstall the environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-deps-'));
  const file = join(dir, 'deps.xml');
  await writeFile(file, `<workflow>
    <step name="a" executor="code">export default () => 1</step>
  </workflow>`);
  const first = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(first.status, 0, first.stderr);
  const envRoot = join(dir, '.workflow', 'environments');
  const envName = (await readdir(envRoot))[0];
  const marker = join(envRoot, envName, 'package.json');
  const before = await stat(marker);
  await writeFile(file, `<workflow>
    <step name="a" executor="code">export default () => 2</step>
  </workflow>`);
  const second = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, '2\n');
  assert.equal((await stat(marker)).mtimeMs, before.mtimeMs);
});

test('generated program preserves nested scopes, inputs, goto, and exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-flow-'));
  const file = join(dir, 'flow.xml');
  await writeFile(file, `<workflow>
    <step name="before" executor="code">export default () => 1</step>
    <goto target="/box/inside">false</goto>
    <scope name="box">
      <step name="inside" executor="code"><![CDATA[export default (wf) => wf.input("label")]]></step>
      <input name="label">"kept"</input>
      <exit>true</exit>
      <step name="after-exit" executor="code">export default () => { throw new Error("after") }</step>
    </scope>
    <goto target="/done">true</goto>
    <step name="unused" executor="code">export default () => { throw new Error("unused") }</step>
    <step name="done" executor="code"><![CDATA[export default (wf) => wf.getReturn("/box/inside")]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'kept\n');
});

test('an unchanged workflow reuses the generated program and a control-flow edit does not rebuild unrelated cells', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-cache-'));
  const file = join(dir, 'flow.xml');
  await writeFile(file, `<workflow>
    <step name="a" executor="code">export default () => 1</step>
    <step name="b" executor="code">export default () => 2</step>
    <goto target="/a">false</goto>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  const { environment, build } = await prepared(dir, workflow);
  const first = await loadOrGenerateProgram({
    workflow, build, environment, workflowPath: file, version: null, cacheRoot: join(dir, '.workflow'),
  });
  const second = await loadOrGenerateProgram({
    workflow, build, environment, workflowPath: file, version: null, cacheRoot: join(dir, '.workflow'),
  });
  assert.equal(first.path, second.path);
  assert.equal((await stat(first.path)).mtimeMs, (await stat(second.path)).mtimeMs);
  assert.ok(first.sourceMap.length > 0);
  assert.deepEqual(second.sourceMap, first.sourceMap);

  const artifact = build.code.find((item) => item.identity.path === '/a').artifactId;
  const artifactPath = join(environment.path, 'artifacts', `${artifact}.mjs`);
  const before = (await stat(artifactPath)).mtimeMs;
  await writeFile(file, `<workflow>
    <step name="a" executor="code">export default () => 1</step>
    <step name="b" executor="code">export default () => 2</step>
    <goto target="/b">false</goto>
  </workflow>`);
  const edited = await loadWorkflow(file);
  const editedBuild = await buildWorkflow(edited, environment, new NodeArtifactBuilder(environment), join(dir, '.workflow'));
  const regenerated = await loadOrGenerateProgram({
    workflow: edited, build: editedBuild, environment, workflowPath: file, version: null, cacheRoot: join(dir, '.workflow'),
  });
  assert.notEqual(regenerated.identity, first.identity);
  assert.equal((await stat(artifactPath)).mtimeMs, before);
});

test('node can run the generated program after the workflow xml is removed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-direct-'));
  const file = join(dir, 'args.xml');
  await writeFile(file, `<workflow>
    <step name="show" executor="code"><![CDATA[export default (wf) => wf.args().join(",") || "none"]]></step>
  </workflow>`);
  const first = spawnSync(process.execPath, [cli, 'exec', file, 'hello'], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, 'hello\n');
  const programs = join(dir, '.workflow', 'programs');
  const identity = (await readdir(programs))[0];
  const binding = (await readdir(join(programs, identity)))[0];
  const program = join(programs, identity, binding, 'workflow.mjs');
  await rm(file);
  const direct = spawnSync(process.execPath, [program, 'direct'], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, 'direct\n');
});

test('program cache keeps source maps and separates local workflow bindings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-bind-'));
  const firstPath = join(dir, 'one.xml');
  const secondPath = join(dir, 'two.xml');
  const xml = `<workflow><step name="a" executor="code">export default () => 1</step></workflow>`;
  await writeFile(firstPath, xml);
  await writeFile(secondPath, xml);
  const firstWorkflow = await loadWorkflow(firstPath);
  const secondWorkflow = await loadWorkflow(secondPath);
  const { environment, build } = await prepared(dir, firstWorkflow);
  const first = await loadOrGenerateProgram({
    workflow: firstWorkflow, build, environment, workflowPath: firstPath, version: null, cacheRoot: join(dir, '.workflow'),
  });
  const reused = await loadOrGenerateProgram({
    workflow: firstWorkflow, build, environment, workflowPath: firstPath, version: null, cacheRoot: join(dir, '.workflow'),
  });
  const second = await loadOrGenerateProgram({
    workflow: secondWorkflow, build, environment, workflowPath: secondPath, version: null, cacheRoot: join(dir, '.workflow'),
  });
  assert.equal(first.identity, second.identity);
  assert.notEqual(first.path, second.path);
  assert.deepEqual(reused.sourceMap, first.sourceMap);
  assert.ok(reused.sourceMap.length > 0);
  assert.match(first.source, new RegExp(firstPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(second.source, new RegExp(secondPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('generated programs serialize special strings without changing data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-escape-'));
  const workflowPath = join(dir, 'escape.xml');
  await writeFile(workflowPath, `<workflow>
    <step name="quote" executor="code"><![CDATA[export default () => "a\\"b"]]></step>
  </workflow>`);
  const workflow = await loadWorkflow(workflowPath);
  workflow.root.nodes[0].content = 'export default () => "line\u2028sep"';
  const { environment, build } = await prepared(dir, workflow);
  const program = new JavaScriptProgramGenerator().generate({
    workflow, build, environment, workflowPath, version: null,
  });
  const programPath = join(dir, 'workflow.mjs');
  await writeFile(programPath, program.source);
  const checked = spawnSync(process.execPath, ['--check', programPath], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(program.source, /\\\\u2028|\\u2028/);
});

test('a valid program cache hit reuses stored source without regenerating or checking syntax', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-gen-hit-'));
  const file = join(dir, 'flow.xml');
  await writeFile(file, `<workflow><step name="a" executor="code">export default () => 1</step></workflow>`);
  const workflow = await loadWorkflow(file);
  const { environment, build } = await prepared(dir, workflow);
  const first = await loadOrGenerateProgram({
    workflow, build, environment, workflowPath: file, version: null, cacheRoot: join(dir, '.workflow'),
  });
  const readyPath = `${first.path}.ready.json`;
  const marked = `/* cache-hit-marker */\n${first.source}`;
  await writeFile(first.path, marked);
  const ready = JSON.parse(await readFile(readyPath, 'utf8'));
  ready.hash = sha256(marked);
  await writeFile(readyPath, `${JSON.stringify(ready)}\n`);
  const reused = await loadOrGenerateProgram({
    workflow, build, environment, workflowPath: file, version: null, cacheRoot: join(dir, '.workflow'),
  });
  assert.equal(reused.source, marked);
  assert.match(await readFile(first.path, 'utf8'), /cache-hit-marker/);

  const invalid = 'this is not valid javascript';
  await writeFile(first.path, invalid);
  ready.hash = sha256(invalid);
  await writeFile(readyPath, `${JSON.stringify(ready)}\n`);
  const unchecked = await loadOrGenerateProgram({
    workflow, build, environment, workflowPath: file, version: null, cacheRoot: join(dir, '.workflow'),
  });
  assert.equal(unchecked.source, invalid);

  await writeFile(first.path, `${invalid}\n`);
  const rebuilt = await loadOrGenerateProgram({
    workflow, build, environment, workflowPath: file, version: null, cacheRoot: join(dir, '.workflow'),
  });
  assert.notEqual(rebuilt.source, `${invalid}\n`);
  assert.match(rebuilt.source, /runtime\.invokeStep/);
  const checked = spawnSync(process.execPath, ['--check', rebuilt.path], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
});

test('generated program source does not embed a workflow interpreter', async () => {
  const source = await readFile(resolve('src/generator/javascript.ts'), 'utf8');
  const bootstrap = await readFile(resolve('src/runtime/bootstrap.ts'), 'utf8');
  assert.match(source, /switch \(pc\)/);
  assert.doesNotMatch(bootstrap, /schedule|workflow\.nodes|invokeStep/);
});
