import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { NodeArtifactBuilder } from '../dist/adapters/node/artifacts.js';
import { buildWorkflow } from '../dist/builder/builder.js';
import { collectBuildUnits } from '../dist/builder/collect.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { loadWorkflow } from '../dist/xml/workflow.js';

const cli = resolve('dist/cli.js');

async function prepare(dir, workflow) {
  const requirements = resolveResources(workflow.environment);
  const environment = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(requirements);
  return environment;
}

test('builder does not execute cells or call an LLM', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-build-side-'));
  const marker = join(dir, 'ran');
  const workflowPath = join(dir, 'side.xml');
  await writeFile(workflowPath, `<workflow>
    <step name="touch" executor="code"><![CDATA[export default () => { process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); return 1; }]]></step>
    <step name="ask" executor="llm" config='{"model":"openai/gpt-4.1-mini"}'>hello {{ wf.getState("n") }}</step>
  </workflow>`);
  const workflow = await loadWorkflow(workflowPath);
  const environment = await prepare(dir, workflow);
  const build = await buildWorkflow(workflow, environment, new NodeArtifactBuilder(environment), join(dir, '.workflow'));
  assert.equal(build.code.length, 1);
  assert.equal(build.expressions.length, 1);
  await assert.rejects(() => access(marker));
});

test('builder collects nested code cells and every expression kind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-collect-'));
  const workflowPath = join(dir, 'collect.xml');
  await writeFile(workflowPath, `<workflow>
    <input name="root">wf.arg(0)</input>
    <step name="top" executor="code">export default () => 1</step>
    <scope name="outer">
      <input name="inner">"box"</input>
      <step name="nested" executor="code">export default () => 2</step>
      <exit>false</exit>
      <scope name="deep">
        <step name="leaf" executor="code">export default () => 3</step>
      </scope>
    </scope>
    <step name="ask" executor="llm" config='{"model":"cursor"}'>A {{ wf.getState("n") }} B {{ wf.arg(0) }}</step>
    <goto target="/top">false</goto>
  </workflow>`);
  const workflow = await loadWorkflow(workflowPath);
  const collected = collectBuildUnits(workflow);
  assert.deepEqual(collected.code.map((cell) => cell.identity.path), ['/top', '/outer/nested', '/outer/deep/leaf']);
  assert.deepEqual(collected.expressions.map((item) => `${item.role}:${item.expression}`), [
    'input:wf.arg(0)',
    'input:"box"',
    'exit:false',
    'prompt:wf.getState("n")',
    'prompt:wf.arg(0)',
    'goto:false',
  ]);
  const environment = await prepare(dir, workflow);
  const build = await buildWorkflow(workflow, environment, new NodeArtifactBuilder(environment), join(dir, '.workflow'));
  assert.equal(build.code.length, 3);
  assert.equal(build.expressions.length, 6);
  assert.ok(build.expressions.some((item) => item.identity.path === '/' && item.role === 'goto'));
  assert.ok(build.expressions.some((item) => item.identity.path === '/outer' && item.role === 'exit'));
  assert.equal(JSON.parse(JSON.stringify(build)).artifacts.length, build.artifacts.length);
  assert.ok(build.artifacts.every((artifact) => !artifact.entryPoint.startsWith('/')));
});

test('unchanged cells reuse artifacts and a single edit rebuilds only that cell', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-reuse-art-'));
  const firstPath = join(dir, 'first.xml');
  await writeFile(firstPath, `<workflow>
    <step name="a" executor="code">export default () => 1</step>
    <step name="b" executor="code">export default () => 2</step>
  </workflow>`);
  const first = await loadWorkflow(firstPath);
  const environment = await prepare(dir, first);
  const builder = new NodeArtifactBuilder(environment);
  const built = await buildWorkflow(first, environment, builder, join(dir, '.workflow'));
  const artifactDir = join(environment.path, 'artifacts');
  const before = Object.fromEntries(await Promise.all(built.artifacts.map(async (artifact) => {
    const info = await stat(join(environment.path, artifact.entryPoint));
    return [artifact.id, info.mtimeMs];
  })));
  const again = await buildWorkflow(first, environment, builder, join(dir, '.workflow'));
  assert.deepEqual(again.artifacts.map((artifact) => artifact.id).sort(), built.artifacts.map((artifact) => artifact.id).sort());
  for (const artifact of again.artifacts) {
    assert.equal((await stat(join(environment.path, artifact.entryPoint))).mtimeMs, before[artifact.id]);
  }

  const secondPath = join(dir, 'second.xml');
  await writeFile(secondPath, `<workflow>
    <step name="a" executor="code">export default () => 9</step>
    <step name="b" executor="code">export default () => 2</step>
  </workflow>`);
  const second = await loadWorkflow(secondPath);
  const rebuilt = await buildWorkflow(second, environment, builder, join(dir, '.workflow'));
  const kept = built.code.find((item) => item.identity.path === '/b').artifactId;
  const changed = built.code.find((item) => item.identity.path === '/a').artifactId;
  assert.equal(rebuilt.code.find((item) => item.identity.path === '/b').artifactId, kept);
  assert.notEqual(rebuilt.code.find((item) => item.identity.path === '/a').artifactId, changed);
  assert.equal((await stat(join(environment.path, `artifacts/${kept}.mjs`))).mtimeMs, before[kept]);
  assert.ok((await readdir(artifactDir)).length >= 3);
});

test('changing one cell does not reinstall dependencies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-build-deps-'));
  const workflowPath = join(dir, 'deps.xml');
  await writeFile(workflowPath, `<workflow>
    <step name="a" executor="code">export default () => 1</step>
  </workflow>`);
  const workflow = await loadWorkflow(workflowPath);
  const environment = await prepare(dir, workflow);
  const marker = join(environment.path, 'package.json');
  const before = await stat(marker);
  await buildWorkflow(workflow, environment, new NodeArtifactBuilder(environment), join(dir, '.workflow'));
  await writeFile(workflowPath, `<workflow>
    <step name="a" executor="code">export default () => 2</step>
  </workflow>`);
  const edited = await loadWorkflow(workflowPath);
  const reused = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources(edited.environment));
  await buildWorkflow(edited, reused, new NodeArtifactBuilder(reused), join(dir, '.workflow'));
  const after = await stat(marker);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(reused.path, environment.path);
  assert.equal(reused.requirementsIdentity, environment.requirementsIdentity);
});

test('compiler or environment changes invalidate artifact cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-invalidate-'));
  const jsPath = join(dir, 'js.xml');
  const tsPath = join(dir, 'ts.xml');
  await writeFile(jsPath, `<workflow env="javascript"><step name="a" executor="code">export default () => 1</step></workflow>`);
  await writeFile(tsPath, `<workflow env="typescript"><step name="a" executor="code">export default (): number => 1</step></workflow>`);
  const jsWorkflow = await loadWorkflow(jsPath);
  const tsWorkflow = await loadWorkflow(tsPath);
  const jsEnv = await prepare(dir, jsWorkflow);
  const tsEnv = await prepare(dir, tsWorkflow);
  assert.equal(jsEnv.path, tsEnv.path);
  const jsBuild = await buildWorkflow(jsWorkflow, jsEnv, new NodeArtifactBuilder(jsEnv), join(dir, '.workflow'));
  const tsBuild = await buildWorkflow(tsWorkflow, tsEnv, new NodeArtifactBuilder(tsEnv), join(dir, '.workflow'));
  assert.notEqual(jsBuild.code[0].artifactId, tsBuild.code[0].artifactId);

  const other = { ...jsEnv, resolvedIdentity: `${jsEnv.resolvedIdentity}-other`, compiler: 'other-compiler' };
  const otherBuild = await buildWorkflow(jsWorkflow, other, new NodeArtifactBuilder(other), join(dir, '.workflow'));
  assert.notEqual(otherBuild.code[0].artifactId, jsBuild.code[0].artifactId);
});

test('concurrent builds do not publish a damaged artifact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-build-concurrent-'));
  const workflowPath = join(dir, 'concurrent.xml');
  await writeFile(workflowPath, `<workflow><step name="a" executor="code">export default () => 1</step></workflow>`);
  const workflow = await loadWorkflow(workflowPath);
  const environment = await prepare(dir, workflow);
  const script = `
    import { loadWorkflow } from ${JSON.stringify(resolve('dist/xml/workflow.js'))};
    import { EnvironmentManager } from ${JSON.stringify(resolve('dist/resources/manager.js'))};
    import { resolveResources } from ${JSON.stringify(resolve('dist/resources/resolver.js'))};
    import { buildWorkflow } from ${JSON.stringify(resolve('dist/builder/builder.js'))};
    import { NodeArtifactBuilder } from ${JSON.stringify(resolve('dist/adapters/node/artifacts.js'))};
    const workflow = await loadWorkflow(${JSON.stringify(workflowPath)});
    const environment = await new EnvironmentManager(undefined, ${JSON.stringify(join(dir, '.workflow'))}).prepare(resolveResources(workflow.environment));
    const build = await buildWorkflow(workflow, environment, new NodeArtifactBuilder(environment), ${JSON.stringify(join(dir, '.workflow'))});
    console.log(build.code[0].artifactId);
  `;
  const run = () => new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, encoding: 'utf8' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      if (code === 0) resolvePromise(stdout.trim());
      else reject(new Error(stderr || stdout));
    });
  });
  const [left, right] = await Promise.all([run(), run()]);
  assert.equal(left, right);
  const modulePath = join(environment.path, 'artifacts', `${left}.mjs`);
  const record = JSON.parse(await readFile(join(environment.path, 'artifacts', `${left}.json`), 'utf8'));
  assert.equal(record.id, left);
  assert.match(await readFile(modulePath, 'utf8'), /export default/);
});

test('builder failure does not execute the workflow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-build-fail-'));
  const marker = join(dir, 'ran');
  const workflowPath = join(dir, 'bad.xml');
  await writeFile(workflowPath, `<workflow env="typescript">
    <step name="bad" executor="code">export default (): number =></step>
    <step name="later" executor="code"><![CDATA[export default () => { process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); return 1; }]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', workflowPath], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Cell 'bad'/);
  assert.match(run.stderr, /\/bad/);
  await assert.rejects(() => access(marker));
});

test('artifact lookup rejects a mismatched environment and an escaping entry point', async () => {
  const { artifactModulePath, codeArtifact } = await import('../dist/builder/lookup.js');
  const environment = {
    requirementsIdentity: 'req',
    resolvedIdentity: 'env-a',
    path: '/tmp/orcell-art-root',
    language: 'javascript',
    runtime: 'node',
    runtimeVersion: '22.0.0',
    executable: process.execPath,
    compiler: null,
  };
  const artifact = {
    id: 'abc',
    kind: 'code',
    language: 'javascript',
    format: 'esm',
    environmentIdentity: 'env-a',
    entryPoint: 'artifacts/abc.mjs',
    contentHash: 'hash',
    compiler: null,
  };
  const build = {
    environmentIdentity: 'env-a',
    artifacts: [artifact],
    code: [{ key: '/a', identity: { path: '/a', scopes: [], name: 'a', index: 0 }, artifactId: 'abc' }],
    expressions: [],
  };
  const step = { type: 'step', identity: { path: '/a', scopes: [], name: 'a', index: 0 }, name: 'a', executor: 'code', content: '', config: { executor: 'code' }, static: false };
  assert.equal(codeArtifact(build, step, environment).id, 'abc');
  assert.throws(() => codeArtifact(build, step, { ...environment, resolvedIdentity: 'env-b' }), /does not match the prepared environment/);
  assert.throws(() => codeArtifact({ ...build, artifacts: [{ ...artifact, kind: 'expression' }] }, step, environment), /not a code artifact/);
  assert.throws(() => artifactModulePath(environment, { ...artifact, environmentIdentity: 'env-b' }), /does not match the prepared environment/);
  assert.throws(() => artifactModulePath(environment, { ...artifact, entryPoint: '../escape.mjs' }), /escapes the artifact root/);
  assert.throws(() => artifactModulePath(environment, { ...artifact, entryPoint: '/tmp/escape.mjs' }), /must be relative/);
});

test('executors no longer compile cells or expressions', async () => {
  const code = await readFile(resolve('src/executors/code.ts'), 'utf8');
  const expression = await readFile(resolve('src/adapters/node/expression.ts'), 'utf8');
  assert.doesNotMatch(code, /compileCell|selectLoader|transpile/);
  assert.doesNotMatch(expression, /selectLoader|transpile|compile\(/);
});

test('retry and repeated goto do not rebuild artifacts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-rebuild-'));
  const workflowPath = join(dir, 'loop.xml');
  await writeFile(workflowPath, `<workflow>
    <step name="inc" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState('n') ?? 0) + 1; wf.setState('n', n); return n; }]]></step>
    <goto target="/inc"><![CDATA[(wf.getState('n') ?? 0) < 3]]></goto>
  </workflow>`);
  const first = spawnSync(process.execPath, [cli, 'exec', workflowPath], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, '3\n');
  const envRoot = join(dir, '.workflow', 'environments');
  const envName = (await readdir(envRoot))[0];
  const artifactDir = join(envRoot, envName, 'artifacts');
  const names = (await readdir(artifactDir)).filter((name) => name.endsWith('.mjs'));
  const before = Object.fromEntries(await Promise.all(names.map(async (name) => [name, (await stat(join(artifactDir, name))).mtimeMs])));
  const second = spawnSync(process.execPath, [cli, 'exec', workflowPath], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(second.status, 0, second.stderr);
  for (const name of names) {
    assert.equal((await stat(join(artifactDir, name))).mtimeMs, before[name]);
  }
});

test('damaged artifacts are not reused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-bad-art-'));
  const workflowPath = join(dir, 'one.xml');
  await writeFile(workflowPath, `<workflow><step name="a" executor="code">export default () => 1</step></workflow>`);
  const workflow = await loadWorkflow(workflowPath);
  const environment = await prepare(dir, workflow);
  const builder = new NodeArtifactBuilder(environment);
  const built = await buildWorkflow(workflow, environment, builder, join(dir, '.workflow'));
  const artifact = built.artifacts[0];
  await writeFile(join(environment.path, artifact.entryPoint), 'broken');
  const rebuilt = await buildWorkflow(workflow, environment, builder, join(dir, '.workflow'));
  assert.equal(rebuilt.artifacts[0].id, artifact.id);
  assert.match(await readFile(join(environment.path, artifact.entryPoint), 'utf8'), /export default/);
});
