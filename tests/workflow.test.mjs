import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NodeAdapter } from '../dist/adapters/node/adapter.js';
import { selectLoader } from '../dist/loaders/select.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { loadWorkflow } from '../dist/xml/workflow.js';
import { parseLlmModel } from '../dist/runners/llm-model.js';
import { tokenUsageFromClaude, tokenUsageFromCodexStdout, tokenUsageFromCursor, tokenUsageFromGateway } from '../dist/runners/token-usage.js';
import { symlink } from 'node:fs/promises';

const cli = resolve('dist/cli.js');

function invoke(command, file, cwd = process.cwd()) {
  return spawnSync(process.execPath, [cli, command, file], { encoding: 'utf8', timeout: 20000, cwd });
}

test('normalizes dependency order and validates map syntax', () => {
  const adapter = new NodeAdapter();
  const left = adapter.normalizeDependencies('{"z":"2","a":"1"}');
  const right = adapter.normalizeDependencies('{"a":"1","z":"2"}');
  assert.deepEqual(left, right);
  assert.throws(() => adapter.normalizeDependencies('["not a map"]'));
  assert.throws(() => adapter.normalizeDependencies('{"a":12}'));
});

test('only full language names are accepted by the loader', () => {
  assert.equal(resolveResources({ lang: 'javascript' }).language, 'javascript');
  assert.equal(resolveResources({ lang: 'typescript' }).language, 'typescript');
  assert.throws(() => resolveResources({ lang: 'js' }), /Unsupported language/);
  assert.throws(() => resolveResources({ lang: 'ts' }), /Unsupported language/);
});

test('scope requires a name and flattens its cells', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-scope-'));
  const named = join(dir, 'named.xml');
  await writeFile(named, `<workflow>
    <scope name="resume">
      <description static="true">The cell returns 7.</description>
      <step name="read" executor="code">export default () => 7</step>
    </scope>
  </workflow>`);
  const run = invoke('exec', named, dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '7\n');

  const addressed = join(dir, 'addressed.xml');
  await writeFile(addressed, `<workflow>
    <scope name="box">
      <step name="a" executor="code">export default () => 3</step>
    </scope>
    <step name="b" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/box/a"), wf.getReturn("a") ?? "missing", wf.getReturn("./a") ?? "missing"].join(",")]]></step>
  </workflow>`);
  const addressedRun = invoke('exec', addressed, dir);
  assert.equal(addressedRun.status, 0, addressedRun.stderr);
  assert.equal(addressedRun.stdout, '3,missing,missing\n');

  const missing = join(dir, 'missing.xml');
  await writeFile(missing, `<workflow><scope><step name="read" executor="code">export default () => 7</step></scope></workflow>`);
  assert.notEqual(invoke('validate', missing, dir).status, 0);

  const duplicate = join(dir, 'duplicate.xml');
  await writeFile(duplicate, `<workflow><scope name="a"/><scope name="a"/></workflow>`);
  assert.notEqual(invoke('validate', duplicate, dir).status, 0);

  const jumped = join(dir, 'goto.xml');
  await writeFile(jumped, `<workflow><scope name="loop"><goto target="read">true</goto></scope></workflow>`);
  assert.notEqual(invoke('validate', jumped, dir).status, 0);

  const nestedGoto = join(dir, 'nested-goto.xml');
  await writeFile(nestedGoto, `<workflow><scope name="outer"><scope name="inner"><goto target="read">true</goto></scope></scope></workflow>`);
  assert.notEqual(invoke('validate', nestedGoto, dir).status, 0);

  const nestedDuplicate = join(dir, 'nested-duplicate.xml');
  await writeFile(nestedDuplicate, `<workflow><scope name="a"><scope name="a"/></scope></workflow>`);
  assert.notEqual(invoke('validate', nestedDuplicate, dir).status, 0);

  const nested = join(dir, 'nested.xml');
  await writeFile(nested, `<workflow>
    <step name="root" executor="code"><![CDATA[export default (wf) => { wf.setState("n", 1); return 1; }]]></step>
    <scope name="outer">
      <step name="write" executor="code"><![CDATA[export default (wf) => { wf.setState("n", 2); return wf.getState("n"); }]]></step>
      <scope name="inner">
        <step name="deeper" executor="code"><![CDATA[export default (wf) => { const seen = wf.getState("n"); wf.setState("n", 3); return seen; }]]></step>
      </scope>
      <step name="again" executor="code"><![CDATA[export default (wf) => wf.getState("n")]]></step>
    </scope>
    <scope name="side">
      <step name="peek" executor="code"><![CDATA[export default (wf) => wf.getState("n")]]></step>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => [wf.getState("n"), wf.getReturn("/outer/write"), wf.getReturn("outer/inner/deeper"), wf.getReturn("./outer/again"), wf.getReturn("/side/peek"), wf.getReturn("/inner/deeper") ?? "missing"].join(",")]]></step>
  </workflow>`);
  const nestedRun = invoke('exec', nested, dir);
  assert.equal(nestedRun.status, 0, nestedRun.stderr);
  assert.equal(nestedRun.stdout, '1,2,2,2,1,missing\n');

  const returns = join(dir, 'returns.xml');
  await writeFile(returns, `<workflow>
    <step name="top" executor="code">export default () => "from-root"</step>
    <scope name="outer">
      <step name="mid" executor="code"><![CDATA[export default (wf) => wf.getReturn("../top")]]></step>
      <scope name="inner">
        <step name="deep" executor="code"><![CDATA[export default (wf) => [wf.getReturn("../../top"), wf.getReturn("../mid"), wf.getReturn("/outer/mid"), wf.getReturn("./nope") ?? "missing"].join("+")]]></step>
      </scope>
    </scope>
    <step name="back" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/outer/inner/deep"), wf.getReturn("deep") ?? "missing", wf.getReturn("/inner/deep") ?? "missing"].join(",")]]></step>
  </workflow>`);
  const returnsRun = invoke('exec', returns, dir);
  assert.equal(returnsRun.status, 0, returnsRun.stderr);
  assert.equal(returnsRun.stdout, 'from-root+from-root+from-root+missing,missing,missing\n');

  const paths = join(dir, 'paths.xml');
  await writeFile(paths, `<workflow>
    <step name="root" executor="code"><![CDATA[export default (wf) => { wf.setState("n", 1); return wf.getState("/n"); }]]></step>
    <scope name="outer">
      <step name="write" executor="code"><![CDATA[export default (wf) => { wf.setState("./n", 2); return [wf.getState("./n"), wf.getState("../n"), wf.getState("/n"), wf.getState("n")].join(","); }]]></step>
      <scope name="inner">
        <step name="deeper" executor="code"><![CDATA[export default (wf) => { wf.setState("n", 3); return [wf.getState("./n"), wf.getState("../n"), wf.getState("../../n"), wf.getState("/n"), wf.getState("n")].join(","); }]]></step>
      </scope>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => [wf.getState("n"), wf.getReturn("/outer/write"), wf.getReturn("/outer/inner/deeper")].join("|")]]></step>
  </workflow>`);
  const pathsRun = invoke('exec', paths, dir);
  assert.equal(pathsRun.status, 0, pathsRun.stderr);
  assert.equal(pathsRun.stdout, '1|2,1,1,2|3,2,1,1,3\n');

  const writeParent = join(dir, 'write-parent.xml');
  await writeFile(writeParent, `<workflow><scope name="box"><step name="bad" executor="code"><![CDATA[export default (wf) => { wf.setState("../n", 9); return 1; }]]></step></scope></workflow>`);
  const writeParentRun = invoke('exec', writeParent, dir);
  assert.notEqual(writeParentRun.status, 0);
  assert.match(writeParentRun.stderr, /outside this scope/);

  const readChild = join(dir, 'read-child.xml');
  await writeFile(readChild, `<workflow>
    <scope name="box"><step name="child" executor="code"><![CDATA[export default (wf) => { wf.setState("secret", 5); return 5; }]]></step></scope>
    <step name="parent" executor="code"><![CDATA[export default (wf) => wf.getState("/box/secret")]]></step>
  </workflow>`);
  const readChildRun = invoke('exec', readChild, dir);
  assert.notEqual(readChildRun.status, 0);
  assert.match(readChildRun.stderr, /outside this scope/);

  const slashName = join(dir, 'slash-name.xml');
  await writeFile(slashName, `<workflow><step name="a/b" executor="code">export default () => 1</step></workflow>`);
  assert.notEqual(invoke('validate', slashName, dir).status, 0);
  const dotName = join(dir, 'dot-name.xml');
  await writeFile(dotName, `<workflow><scope name=".."/></workflow>`);
  assert.notEqual(invoke('validate', dotName, dir).status, 0);

  const prompt = join(dir, 'prompt.xml');
  await writeFile(prompt, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}'><![CDATA[Keep {{ wf.getReturn("/score").n < 80 }}]]></step></workflow>`);
  assert.equal(invoke('validate', prompt, dir).status, 0);
  const loaded = await loadWorkflow(prompt);
  assert.equal(loaded.nodes[0].type, 'step');
  assert.equal(loaded.nodes[0].executor, 'llm');
  assert.equal(loaded.nodes[0].content, 'Keep {{ wf.getReturn("/score").n < 80 }}');
});

test('validate accepts a valid XML and rejects invalid schema', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-test-'));
  const good = join(dir, 'good.xml');
  const bad = join(dir, 'bad.xml');
  await writeFile(good, `<workflow><step name="x" executor="code">export default () => 7</step></workflow>`);
  await writeFile(bad, `<workflow><step executor="code">export default () => 7</step></workflow>`);
  assert.equal(invoke('validate', good).status, 0);
  assert.notEqual(invoke('validate', bad).status, 0);
  const abbreviated = join(dir, 'abbreviated.xml');
  await writeFile(abbreviated, `<workflow env="ts"><step name="x" executor="code">export default () => 7</step></workflow>`);
  assert.notEqual(invoke('validate', abbreviated).status, 0);
  const onCode = join(dir, 'on-code.xml');
  await writeFile(onCode, `<workflow><step name="x" lang="javascript" executor="code">export default () => 7</step></workflow>`);
  assert.notEqual(invoke('validate', onCode).status, 0);
});

test('XSD accepts nonempty version strings; Node.js loader validates them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-version-'));
  const source = 'export default () => 7';
  for (const value of [process.versions.node, '5.9', 'latest', 'v5.9.3']) {
    const file = join(dir, `version-${value}.xml`);
    await writeFile(file, `<workflow env="javascript@${value}"><step name="x" executor="code">${source}</step></workflow>`);
    assert.equal(invoke('validate', file).status, 0, `XSD should not reject version: ${value}`);
  }
  assert.equal(resolveResources({ lang: 'typescript', version: process.versions.node }).resolvedRuntime, `node@${process.versions.node}`);
  assert.equal(resolveResources({ lang: 'typescript' }).resolvedRuntime, `node@${process.versions.node}`);
  assert.equal(resolveResources({ lang: 'typescript', version: '20.11.1' }).resolvedRuntime, 'node@20.11.1');
  assert.throws(() => resolveResources({ lang: 'typescript', version: 'latest' }), /invalid Node\.js version/);
  assert.throws(() => resolveResources({ lang: 'typescript', version: '5.9' }), /invalid Node\.js version/);
  assert.throws(() => resolveResources({ lang: 'typescript', version: 'v5.9.3' }), /invalid Node\.js version/);
});

test('workflow lang and version select the expression environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-workflow-env-'));
  const accepted = join(dir, 'accepted.xml');
  const rejected = join(dir, 'rejected.xml');
  await writeFile(accepted, `<workflow env="typescript@20.11.1"><step name="x" executor="code">export default () => 1</step></workflow>`);
  await writeFile(rejected, `<workflow env="ts"><step name="x" executor="code">export default () => 1</step></workflow>`);
  assert.equal(invoke('validate', accepted).status, 0);
  assert.notEqual(invoke('validate', rejected).status, 0);
  const selected = resolveResources({ lang: 'typescript', version: '20.11.1', dependencies: '{"lodash-es":"4.17.21"}' });
  assert.equal(selected.language, 'typescript');
  assert.equal(selected.resolvedRuntime, 'node@20.11.1');
  assert.deepEqual(selected.dependencies, { 'lodash-es': '4.17.21' });
  assert.match(selected.toolchain.compiler, /^typescript@/);
  assert.equal(resolveResources({ lang: 'javascript' }).resolvedRuntime, `node@${process.versions.node}`);
  assert.throws(() => resolveResources({ lang: 'javascript', version: 'latest' }), /Workflow has an invalid Node\.js version/);

  const version = '99.0.1';
  const binDir = join(dir, '.workflow', 'runtimes', 'node', version, 'bin');
  await mkdir(binDir, { recursive: true });
  const nodePath = join(binDir, 'node');
  const marker = join(dir, 'node.log');
  await writeFile(nodePath, `#!/bin/sh\necho invoked >> "${marker}"\nexec "${process.execPath}" "$@"\n`);
  await chmod(nodePath, 0o755);
  const workflow = join(dir, 'selected.xml');
  await writeFile(workflow, `<workflow env="javascript@${version}"><step name="x" executor="code">export default () => 4</step></workflow>`);
  const run = invoke('exec', workflow, dir);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(run.stdout, '4\n');
  assert.match(await readFile(marker, 'utf8'), /invoked/);
  const logs = (await readdir(join(dir, '.workflow'))).filter((file) => file.endsWith('.log'));
  const content = await readFile(join(dir, '.workflow', logs[0]), 'utf8');
  assert.match(content, /"lang":"javascript"/);
  assert.match(content, /"runtime":"node@99\.0\.1"/);
  const invalid = join(dir, 'invalid.xml');
  await writeFile(invalid, `<workflow env="javascript@latest"><step name="x" executor="code">export default () => "ran"</step></workflow>`);
  const failed = invoke('exec', invalid, dir);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Workflow has an invalid Node\.js version 'latest'/);
  assert.doesNotMatch(failed.stdout, /ran/);
});

test('a single-line expression runs in the workflow environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-expr-'));
  const version = '99.0.2';
  const binDir = join(dir, '.workflow', 'runtimes', 'node', version, 'bin');
  await mkdir(binDir, { recursive: true });
  const nodePath = join(binDir, 'node');
  const marker = join(dir, 'node.log');
  await writeFile(nodePath, `#!/bin/sh\necho invoked >> "${marker}"\nexec "${process.execPath}" "$@"\n`);
  await chmod(nodePath, 0o755);
  const script = `
import { NodeArtifactBuilder } from ${JSON.stringify(resolve('dist/adapters/node/artifacts.js'))};
import { NodeExpressionEvaluator } from ${JSON.stringify(resolve('dist/adapters/node/expression.js'))};
import { createNodeWorker } from ${JSON.stringify(resolve('dist/adapters/node/worker.js'))};
import { buildWorkflow } from ${JSON.stringify(resolve('dist/builder/builder.js'))};
import { EnvironmentManager } from ${JSON.stringify(resolve('dist/resources/manager.js'))};
import { resolveResources } from ${JSON.stringify(resolve('dist/resources/resolver.js'))};
import { WorkflowContext } from ${JSON.stringify(resolve('dist/runtime/context.js'))};
import { interpolatePrompt } from ${JSON.stringify(resolve('dist/runtime/expressions.js'))};
import { WorkerManager } from ${JSON.stringify(resolve('dist/workers/manager.js'))};
const manager = new EnvironmentManager();
const js = await manager.prepare(resolveResources({ lang: 'javascript', version: ${JSON.stringify(version)} }));
const ts = await manager.prepare(resolveResources({ lang: 'typescript' }));
const expressions = [
  'wf.getState("n")',
  'wf.getState("./n")',
  'wf.getState("../n")',
  'wf.getState("/n")',
  'wf.getState("n") + 1',
  'wf.getReturn("fetch").job',
  'wf.getReturn("./fetch").job',
  'wf.getReturn("../fetch").job',
  'wf.getReturn("/resume/fetch").job',
  'wf.arg(0)',
  'wf.args().join(",")',
  'wf.input("label")',
];
function workflowFor(lang, lines) {
  return {
    type: 'workflow',
    identity: { path: '/', scopes: [], index: 0 },
    lang,
    mode: 'sequential',
    nodes: lines.map((expression, index) => ({
      type: 'input',
      identity: { path: '/', scopes: [], name: 'e' + index, index },
      name: 'e' + index,
      expression,
    })),
  };
}
const jsBuild = await buildWorkflow(workflowFor('javascript', expressions), js, new NodeArtifactBuilder(js));
const tsBuild = await buildWorkflow(workflowFor('typescript', ['(wf.getState("n") as number) + 1']), ts, new NodeArtifactBuilder(ts));
const jsWorkers = new WorkerManager(() => createNodeWorker(js));
const tsWorkers = new WorkerManager(() => createNodeWorker(ts));
const jsExpr = new NodeExpressionEvaluator(js, jsBuild, jsWorkers);
const tsExpr = new NodeExpressionEvaluator(ts, tsBuild, tsWorkers);
const wf = new WorkflowContext(['hello', 'world']);
wf.setState('n', 9);
wf.setState('n', 4, ['box']);
wf.recordReturn('/fetch', { job: 'engineer' });
wf.recordReturn('/resume/fetch', { job: 'scoped' });
wf.recordInput('label', 'kept');
const out = {
  lookup: await interpolatePrompt('{{ wf.getState("n") }}', wf, jsExpr),
  child: await interpolatePrompt('{{ wf.getState("n") }}', wf, jsExpr, ['box']),
  here: await interpolatePrompt('{{ wf.getState("./n") }}', wf, jsExpr, ['box']),
  up: await interpolatePrompt('{{ wf.getState("../n") }}', wf, jsExpr, ['box']),
  root: await interpolatePrompt('{{ wf.getState("/n") }}', wf, jsExpr, ['box']),
  sum: await interpolatePrompt('sum {{ wf.getState("n") + 1 }}', wf, jsExpr),
  label: await interpolatePrompt('{{ wf.getReturn("fetch").job }}', wf, jsExpr),
  hereReturn: await interpolatePrompt('{{ wf.getReturn("./fetch").job }}', wf, jsExpr, ['resume']),
  upReturn: await interpolatePrompt('{{ wf.getReturn("../fetch").job }}', wf, jsExpr, ['resume']),
  scoped: await interpolatePrompt('{{ wf.getReturn("/resume/fetch").job }}', wf, jsExpr),
  arg: await interpolatePrompt('{{ wf.arg(0) }}', wf, jsExpr),
  args: await interpolatePrompt('{{ wf.args().join(",") }}', wf, jsExpr),
  named: await interpolatePrompt('{{ wf.input("label") }}', wf, jsExpr),
  typed: await interpolatePrompt('{{ (wf.getState("n") as number) + 1 }}', wf, tsExpr),
};
try {
  await interpolatePrompt('{{ (\\n1 + 1) }}', wf, jsExpr);
  out.multiline = 'ran';
} catch (error) {
  out.multiline = error.message;
}
try {
  await buildWorkflow(workflowFor('javascript', ['(']), js, new NodeArtifactBuilder(js));
  out.syntax = 'ran';
} catch (error) {
  out.syntax = error.message;
}
try {
  await buildWorkflow(workflowFor('typescript', ['(wf.getState("n") as']), ts, new NodeArtifactBuilder(ts));
  out.transpile = 'ran';
} catch (error) {
  out.transpile = error.message;
}
await jsWorkers.close();
await tsWorkers.close();
console.log(JSON.stringify(out));
`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, `stderr: ${run.stderr}\nstdout: ${run.stdout}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.lookup, '9');
  assert.equal(out.child, '4');
  assert.equal(out.here, '4');
  assert.equal(out.up, '9');
  assert.equal(out.root, '9');
  assert.equal(out.sum, 'sum 10');
  assert.equal(out.label, 'engineer');
  assert.equal(out.hereReturn, 'scoped');
  assert.equal(out.upReturn, 'engineer');
  assert.equal(out.scoped, 'scoped');
  assert.equal(out.arg, 'hello');
  assert.equal(out.args, 'hello,world');
  assert.equal(out.named, 'kept');
  assert.equal(out.typed, '10');
  assert.match(out.multiline, /single line/);
  assert.match(out.syntax, /syntax check|failed/i);
  assert.match(out.transpile, /Expression failed to transpile/);
  assert.match(await readFile(marker, 'utf8'), /invoked/);
});

test('wf.arg reads command-line arguments after the workflow file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-arg-'));
  const file = join(dir, 'args.xml');
  await writeFile(file, `<workflow>
    <step name="show" executor="code"><![CDATA[export default (wf) => wf.args().join(",")]]></step>
    <exit><![CDATA[wf.arg(0) === "stop"]]></exit>
    <step name="kept" executor="code"><![CDATA[export default (wf) => wf.args().join(",") + "-kept"]]></step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', file, 'hello', 'world'], { encoding: 'utf8', timeout: 20000, cwd: dir });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'hello,world-kept\n');

  const stopped = spawnSync(process.execPath, [cli, 'exec', file, 'stop'], { encoding: 'utf8', timeout: 20000, cwd: dir });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(stopped.stdout, 'stop\n');

  const empty = spawnSync(process.execPath, [cli, 'exec', file], { encoding: 'utf8', timeout: 20000, cwd: dir });
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, '-kept\n');

  const missing = join(dir, 'missing.xml');
  await writeFile(missing, `<workflow><step name="a" executor="code"><![CDATA[export default (wf) => wf.arg(0) ?? "missing"]]></step></workflow>`);
  const missingRun = spawnSync(process.execPath, [cli, 'exec', missing], { encoding: 'utf8', timeout: 20000, cwd: dir });
  assert.equal(missingRun.status, 0, missingRun.stderr);
  assert.equal(missingRun.stdout, 'missing\n');

  const invalid = join(dir, 'invalid.xml');
  await writeFile(invalid, `<workflow><step name="a" executor="code">export default (wf) => wf.arg(-1)</step></workflow>`);
  const invalidRun = spawnSync(process.execPath, [cli, 'exec', invalid], { encoding: 'utf8', timeout: 20000, cwd: dir });
  assert.notEqual(invalidRun.status, 0);
  assert.match(invalidRun.stderr, /Argument index is invalid/);

  const validate = spawnSync(process.execPath, [cli, 'validate', file, 'extra'], { encoding: 'utf8', timeout: 20000, cwd: dir });
  assert.equal(validate.status, 2);
  assert.match(validate.stderr, /Usage:/);
});

test('input runs before the other steps in its scope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-input-tag-'));
  const file = join(dir, 'order.xml');
  await writeFile(file, `<workflow>
    <step name="root-cell" executor="code"><![CDATA[export default (wf) => wf.input("first")]]></step>
    <input name="first">"root"</input>
    <scope name="box">
      <step name="before-inner" executor="code"><![CDATA[export default (wf) => wf.input("third") ?? "not-yet"]]></step>
      <input name="second">"box"</input>
      <step name="box-cell" executor="code"><![CDATA[export default (wf) => wf.input("second")]]></step>
      <scope name="inner">
        <step name="inner-cell" executor="code"><![CDATA[export default (wf) => wf.input("third").n]]></step>
        <input name="third"><![CDATA[({ n: 2, ok: false })]]></input>
      </scope>
      <step name="after" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/root-cell"), wf.getReturn("/box/before-inner"), wf.getReturn("/box/box-cell"), wf.getReturn("/box/inner/inner-cell"), wf.input("third").ok].join(",")]]></step>
    </scope>
  </workflow>`);
  const loaded = await loadWorkflow(file);
  assert.deepEqual(loaded.nodes.map((node) => `${node.type}:${node.name ?? ''}`), [
    'step:root-cell',
    'input:first',
    'scope:box',
  ]);
  const box = loaded.nodes[2];
  assert.equal(box.type, 'scope');
  assert.deepEqual(box.nodes.map((node) => `${node.type}:${node.name ?? ''}`), [
    'step:before-inner',
    'input:second',
    'step:box-cell',
    'scope:inner',
    'step:after',
  ]);
  const inner = box.nodes[3];
  assert.equal(inner.type, 'scope');
  assert.deepEqual(inner.nodes.map((node) => `${node.type}:${node.name ?? ''}`), [
    'step:inner-cell',
    'input:third',
  ]);
  const run = invoke('exec', file, dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'root,not-yet,box,2,false\n');

  const fromArg = join(dir, 'arg.xml');
  await writeFile(fromArg, `<workflow>
    <input name="path">wf.arg(0)</input>
    <step name="show" executor="code"><![CDATA[export default (wf) => wf.input("path") ?? "missing"]]></step>
  </workflow>`);
  const withArg = spawnSync(process.execPath, [cli, 'exec', fromArg, 'resume.pdf'], { encoding: 'utf8', timeout: 20000, cwd: dir });
  assert.equal(withArg.status, 0, withArg.stderr);
  assert.equal(withArg.stdout, 'resume.pdf\n');
  const withoutArg = invoke('exec', fromArg, dir);
  assert.equal(withoutArg.status, 0, withoutArg.stderr);
  assert.equal(withoutArg.stdout, 'missing\n');

  const duplicate = join(dir, 'duplicate.xml');
  await writeFile(duplicate, `<workflow><input name="a">1</input><scope name="box"><input name="a">2</input></scope></workflow>`);
  assert.notEqual(invoke('validate', duplicate, dir).status, 0);

  const slash = join(dir, 'slash.xml');
  await writeFile(slash, `<workflow><input name="a/b">1</input></workflow>`);
  assert.notEqual(invoke('validate', slash, dir).status, 0);
});

test('goto jumps when its condition is truthy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-goto-'));
  const skip = join(dir, 'skip.xml');
  await writeFile(skip, `<workflow>
    <step name="a" executor="code">export default () => 1</step>
    <goto target="c">true</goto>
    <step name="b" executor="code">export default () => { throw new Error("skipped") }</step>
    <step name="c" executor="code"><![CDATA[export default (wf) => wf.getReturn("a") + 1]]></step>
  </workflow>`);
  const skipped = invoke('exec', skip, dir);
  assert.equal(skipped.status, 0, `stderr: ${skipped.stderr}`);
  assert.equal(skipped.stdout, '2\n');

  const stay = join(dir, 'stay.xml');
  await writeFile(stay, `<workflow>
    <step name="a" executor="code">export default () => 1</step>
    <goto target="c">false</goto>
    <step name="b" executor="code">export default () => { console.log("kept"); return 5; }</step>
    <step name="c" executor="code">export default () => 9</step>
  </workflow>`);
  const stayed = invoke('exec', stay, dir);
  assert.equal(stayed.status, 0, `stderr: ${stayed.stderr}`);
  assert.match(stayed.stdout, /kept/);
  assert.match(stayed.stdout, /9\n$/);

  const repeat = join(dir, 'repeat.xml');
  await writeFile(repeat, `<workflow>
    <step name="inc" executor="code"><![CDATA[export default (wf) => { const n = wf.getState("n") ?? 0; wf.setState("n", n + 1); return n + 1; }]]></step>
    <goto target="inc"><![CDATA[(wf.getState('n') ?? 0) < 3]]></goto>
  </workflow>`);
  const repeated = invoke('exec', repeat, dir);
  assert.equal(repeated.status, 0, `stderr: ${repeated.stderr}`);
  assert.equal(repeated.stdout, '3\n');

  const missing = join(dir, 'missing.xml');
  await writeFile(missing, `<workflow><step name="a" executor="code">export default () => 1</step><goto target="/missing">true</goto></workflow>`);
  assert.notEqual(invoke('validate', missing).status, 0);

  const scoped = join(dir, 'scoped.xml');
  await writeFile(scoped, `<workflow>
    <step name="before" executor="code">export default () => 1</step>
    <goto target="/box/inside">true</goto>
    <step name="skip" executor="code">export default () => { throw new Error("skipped") }</step>
    <scope name="box"><step name="inside" executor="code">export default () => 7</step></scope>
  </workflow>`);
  const scopedRun = invoke('exec', scoped, dir);
  assert.equal(scopedRun.status, 0, scopedRun.stderr);
  assert.equal(scopedRun.stdout, '7\n');

  const bare = join(dir, 'bare.xml');
  await writeFile(bare, `<workflow><scope name="box"><step name="inside" executor="code">export default () => 7</step></scope><goto target="inside">true</goto></workflow>`);
  assert.notEqual(invoke('validate', bare, dir).status, 0);
});

test('exit ends the scope that contains it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-exit-'));
  const leave = join(dir, 'leave.xml');
  await writeFile(leave, `<workflow>
    <scope name="box">
      <step name="keep" executor="code">export default () => "kept"</step>
      <exit><![CDATA[wf.getReturn("./keep") === "kept"]]></exit>
      <step name="skip" executor="code">export default () => { throw new Error("skipped") }</step>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/box/keep"), wf.getReturn("/box/skip") ?? "missing"].join(",")]]></step>
  </workflow>`);
  const left = invoke('exec', leave, dir);
  assert.equal(left.status, 0, left.stderr);
  assert.equal(left.stdout, 'kept,missing\n');

  const stay = join(dir, 'stay.xml');
  await writeFile(stay, `<workflow>
    <scope name="box">
      <exit>false</exit>
      <step name="kept" executor="code">export default () => 8</step>
    </scope>
  </workflow>`);
  const stayed = invoke('exec', stay, dir);
  assert.equal(stayed.status, 0, stayed.stderr);
  assert.equal(stayed.stdout, '8\n');

  const nested = join(dir, 'nested.xml');
  await writeFile(nested, `<workflow>
    <scope name="outer">
      <scope name="inner">
        <step name="a" executor="code">export default () => "in"</step>
        <exit>true</exit>
        <step name="b" executor="code">export default () => { throw new Error("skipped") }</step>
      </scope>
      <step name="c" executor="code"><![CDATA[export default (wf) => wf.getReturn("/outer/inner/a") + "-out"]]></step>
    </scope>
  </workflow>`);
  const nestedRun = invoke('exec', nested, dir);
  assert.equal(nestedRun.status, 0, nestedRun.stderr);
  assert.equal(nestedRun.stdout, 'in-out\n');

  const root = join(dir, 'root.xml');
  await writeFile(root, `<workflow>
    <step name="a" executor="code">export default () => 4</step>
    <exit>true</exit>
    <step name="b" executor="code">export default () => { throw new Error("skipped") }</step>
  </workflow>`);
  const rootRun = invoke('exec', root, dir);
  assert.equal(rootRun.status, 0, rootRun.stderr);
  assert.equal(rootRun.stdout, '4\n');

  const workflow = join(dir, 'workflow.xml');
  await writeFile(workflow, `<workflow>
    <scope name="box">
      <step name="keep" executor="code">export default () => "kept"</step>
      <exit stop="all">true</exit>
      <step name="skip" executor="code">export default () => { throw new Error("inner") }</step>
    </scope>
    <step name="after" executor="code">export default () => { throw new Error("after") }</step>
  </workflow>`);
  const stopped = invoke('exec', workflow, dir);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(stopped.stdout, 'kept\n');

  const invalid = join(dir, 'invalid-stop.xml');
  await writeFile(invalid, `<workflow><exit stop="cell">true</exit></workflow>`);
  assert.notEqual(invoke('validate', invalid, dir).status, 0);
});

test('an explicit Node.js version is the process that runs the cell', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-node-'));
  const version = '99.0.1';
  const binDir = join(dir, '.workflow', 'runtimes', 'node', version, 'bin');
  await mkdir(binDir, { recursive: true });
  const nodePath = join(binDir, 'node');
  const marker = join(dir, 'node.log');
  await writeFile(nodePath, `#!/bin/sh
echo invoked >> "${marker}"
if [ "$1" = "--check" ]; then
  exec "${process.execPath}" "$@"
fi
exec "${process.execPath}" "$@"
`);
  await chmod(nodePath, 0o755);
  const workflow = join(dir, 'versioned.xml');
  await writeFile(workflow, `<workflow env="javascript@${version}"><step name="x" executor="code">export default () => 1</step></workflow>`);
  const run = invoke('exec', workflow, dir);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(run.stdout, '1\n');
  assert.match(await readFile(marker, 'utf8'), /invoked/);
});

test('run executes cells sequentially, commits state, and reuses environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-test-'));
  const workflow = join(dir, 'example.xml');
  await writeFile(workflow, `<workflow>
    <step name="first" executor="code"><![CDATA[
      export default (wf) => { wf.setState('n', 9); console.log('first'); return 8; };
    ]]></step>
    <step name="second" executor="code"><![CDATA[
      export default (wf) => ({ state: wf.getState('n'), previous: wf.getReturn('first') });
    ]]></step>
  </workflow>`);
  const run = invoke('exec', workflow, dir);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.match(run.stdout, /"state": 9/);
  assert.match(run.stdout, /"previous": 8/);
  const environmentRoot = join(dir, '.workflow', 'environments');
  assert.equal((await readdir(environmentRoot)).length, 1);
  const logs = (await readdir(join(dir, '.workflow'))).filter((file) => file.endsWith('.log'));
  assert.equal(logs.length, 1);
  const content = await readFile(join(dir, '.workflow', logs[0]), 'utf8');
  assert.match(content, /"type":"context"/);
  assert.match(content, /"type":"return"/);
});

test('language-specific loaders compile JS and TS separately', () => {
  assert.equal(selectLoader('javascript').lang, 'javascript');
  assert.equal(selectLoader('typescript').lang, 'typescript');
  assert.throws(() => selectLoader('python'), /Unsupported language/);
  assert.throws(() => selectLoader('js'), /Unsupported language/);
  assert.throws(() => selectLoader('ts'), /Unsupported language/);
  assert.equal(selectLoader('javascript').compile('export default () => 1', 'x'), 'export default () => 1');
  const compiled = selectLoader('typescript').compile('export default (): number => 2', 'x');
  assert.match(compiled, /export default/);
  assert.doesNotMatch(compiled, /: number/);
});

test('comment markers can sit beside elements and inside their text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-comments-'));
  const workflow = join(dir, 'comments.xml');
  await writeFile(workflow, `<workflow>
    <comment-start id="root"/>
    <input name="label"><comment-start id="in"/>"kept"<comment-end id="in">not expression</comment-end></input>
    <comment-end id="root">before scope</comment-end>
    <scope name="box">
      <comment-start id="box"/>
      <step name="show" executor="code"><![CDATA[export default (wf) => wf.input("label")]]></step>
      <exit><comment-start id="stop"/>false<comment-end id="stop">continue</comment-end></exit>
      <comment-end id="box">inside scope</comment-end>
    </scope>
    <step name="after" executor="code">export default () => 1</step>
    <goto target="/after"><comment-start id="go"/>false<comment-end id="go">stay</comment-end></goto>
  </workflow>`);
  const run = invoke('exec', workflow, dir);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(run.stdout, '1\n');
});

test('comment markers are excluded from executable source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-test-'));
  const workflow = join(dir, 'annotated.xml');
  await writeFile(workflow, `<workflow>
    <step name="x" executor="code"><comment-start id="a"/><![CDATA[export default () => 2;]]><comment-end id="a">not code {{</comment-end></step>
  </workflow>`);
  const run = invoke('exec', workflow, dir);
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.match(run.stdout, /^2\n$/);
});

test('a workflow uses one environment, and JavaScript and TypeScript share that cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-test-'));
  const typed = join(dir, 'typed.xml');
  await writeFile(typed, `<workflow env="typescript">
    <step name="a" executor="code"><![CDATA[export default (wf: any): number => { wf.setState('a', 4); return 4; }]]></step>
    <step name="b" executor="code"><![CDATA[export default (wf: any): number => wf.getState('a') + 1;]]></step>
  </workflow>`);
  const typedRun = invoke('exec', typed, dir);
  assert.equal(typedRun.status, 0, `stderr: ${typedRun.stderr}`);
  assert.equal(typedRun.stdout.trim(), '5');
  const plain = join(dir, 'plain.xml');
  await writeFile(plain, `<workflow><step name="a" executor="code"><![CDATA[export default () => 1]]></step></workflow>`);
  const plainRun = invoke('exec', plain, dir);
  assert.equal(plainRun.status, 0, `stderr: ${plainRun.stderr}`);
  const dirs = await readdir(join(dir, '.workflow', 'environments'));
  assert.equal(dirs.length, 1);
});

test('llm model selects a subscription CLI or the AI Gateway', () => {
  assert.deepEqual(parseLlmModel('cursor'), { kind: 'cli', cli: 'cursor' });
  assert.deepEqual(parseLlmModel('claude/sonnet'), { kind: 'cli', cli: 'claude', model: 'sonnet' });
  assert.deepEqual(parseLlmModel('codex/gpt-5.1-codex'), { kind: 'cli', cli: 'codex', model: 'gpt-5.1-codex' });
  assert.deepEqual(parseLlmModel('openai/gpt-4.1-mini'), { kind: 'gateway', model: 'openai/gpt-4.1-mini' });
});

async function fakeCliDir(mode) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-cli-'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const script = join(bin, 'fake-cli.mjs');
  const auth = join(dir, 'auth');
  const log = join(dir, 'log');
  await writeFile(script, `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
const bin = basename(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(process.env.ORCELL_FAKE_LOG, bin + ' ' + args.map((arg) => JSON.stringify(arg)).join(' ') + '\\n');
const auth = process.env.ORCELL_FAKE_AUTH;
const mode = process.env.ORCELL_FAKE_MODE;
const signedIn = mode === 'ready' || mode === 'json-retry' || mode === 'json-embedded' || (mode === 'login' && existsSync(auth));
if (bin === 'agent' && args[0] === 'status') {
  process.stdout.write(JSON.stringify({ isAuthenticated: signedIn }));
  process.exit(signedIn ? 0 : 1);
}
if (bin === 'claude' && args[0] === 'auth' && args[1] === 'status') process.exit(signedIn ? 0 : 1);
if (bin === 'codex' && args[0] === 'login' && args[1] === 'status') process.exit(signedIn ? 0 : 1);
if ((bin === 'agent' && args[0] === 'login') || (bin === 'claude' && args[1] === 'login') || (bin === 'codex' && args[0] === 'login')) {
  writeFileSync(auth, 'ok');
  process.exit(0);
}
if (bin === 'agent' && args.includes('--print')) {
  const prompt = args.at(-1);
  let text = prompt.includes('schema') ? '{"decision":"yes"}' : 'cursor-ok';
  if (mode === 'json-retry') text = prompt.includes('previous reply was rejected') ? '{"decision":"yes"}' : 'Still thinking.';
  if (mode === 'json-embedded') text = 'I will return JSON. {"decision":"yes"}';
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: text, usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 0 } }));
  process.exit(0);
}
if (bin === 'claude' && args.includes('-p')) {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'claude-ok', usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 1 } }));
  process.exit(0);
}
if (bin === 'codex' && args[0] === 'exec') {
  const out = args[args.indexOf('-o') + 1];
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { prompt += chunk; });
  process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'token_count', info: { total_token_usage: { input_tokens: 9, cached_input_tokens: 4, output_tokens: 6, reasoning_output_tokens: 2, total_tokens: 19 } } }) + '\\n');
    writeFileSync(out, prompt.includes('schema') ? '{"decision":"yes"}' : 'codex-ok');
    process.exit(0);
  });
}
`);
  await chmod(script, 0o755);
  for (const name of ['agent', 'claude', 'codex']) await symlink(script, join(bin, name));
  return { dir, bin, auth, log, mode };
}

function cliEnv(fake, extra = {}) {
  const env = { ...process.env, ...extra, PATH: `${fake.bin}:${process.env.PATH}`, ORCELL_FAKE_LOG: fake.log, ORCELL_FAKE_AUTH: fake.auth, ORCELL_FAKE_MODE: fake.mode };
  delete env.AI_GATEWAY_API_KEY;
  return env;
}

test('a signed-in subscription CLI answers without an API key', async () => {
  const fake = await fakeCliDir('ready');
  const workflow = join(fake.dir, 'cursor.xml');
  await writeFile(workflow, `<workflow>
    <step name="ask" executor="llm" config='{"model":"cursor","key":"env:AI_GATEWAY_API_KEY","temperature":0.2}'>hello</step>
  </workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', workflow], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: cliEnv(fake) });
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.equal(run.stdout, 'cursor-ok\n');
  const log = await readFile(fake.log, 'utf8');
  assert.match(log, /agent "status"/);
  assert.match(log, /"--mode" "ask"/);
  assert.match(log, /"--output-format" "json"/);
  assert.doesNotMatch(log, /"login"/);
  const usage = (await usageEvents(fake.dir)).find((event) => event.cell === 'ask');
  assert.deepEqual(
    { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedInputTokens, totalTokens: usage.totalTokens },
    { inputTokens: 11, outputTokens: 7, cachedInputTokens: 3, totalTokens: 21 },
  );
});

test('claude and codex model names are forwarded and JSON output is validated', async () => {
  const fake = await fakeCliDir('ready');
  const claudeFile = join(fake.dir, 'claude.xml');
  const codexFile = join(fake.dir, 'codex.xml');
  await writeFile(claudeFile, `<workflow><step name="ask" executor="llm" config='{"model":"claude/sonnet"}'>hello</step></workflow>`);
  await writeFile(codexFile, `<workflow><step name="ask" executor="llm" config='{"model":"codex"}' output='{"type":"object","properties":{"decision":{"type":"string"}},"required":["decision"],"additionalProperties":false}'>judge</step></workflow>`);
  const claude = spawnSync(process.execPath, [cli, 'exec', claudeFile], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: cliEnv(fake) });
  const codex = spawnSync(process.execPath, [cli, 'exec', codexFile], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: cliEnv(fake) });
  assert.equal(claude.status, 0, `stderr: ${claude.stderr}`);
  assert.equal(claude.stdout, 'claude-ok\n');
  assert.equal(codex.status, 0, `stderr: ${codex.stderr}`);
  assert.match(codex.stdout, /"decision": "yes"/);
  const log = await readFile(fake.log, 'utf8');
  assert.match(log, /claude "-p".*"--model" "sonnet"/);
  assert.match(log, /codex "exec".*"--json"/);
  const usage = await usageEvents(fake.dir);
  const claudeUsage = usage.find((event) => event.model === 'claude/sonnet');
  const codexUsage = usage.find((event) => event.model === 'codex');
  assert.equal(claudeUsage.inputTokens, 5);
  assert.equal(claudeUsage.cachedInputTokens, 1);
  assert.equal(claudeUsage.totalTokens, 8);
  assert.equal(codexUsage.inputTokens, 9);
  assert.equal(codexUsage.reasoningTokens, 2);
  assert.equal(codexUsage.totalTokens, 19);
});

test('an LLM schema reply retries only when retry is set', async () => {
  const schema = '{"type":"object","properties":{"decision":{"type":"string"}},"required":["decision"],"additionalProperties":false}';
  const retry = await fakeCliDir('json-retry');
  const retryFile = join(retry.dir, 'retry.xml');
  await writeFile(retryFile, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' retry="2" output='${schema}'>judge</step></workflow>`);
  const retried = spawnSync(process.execPath, [cli, 'exec', retryFile], { encoding: 'utf8', timeout: 20000, cwd: retry.dir, env: cliEnv(retry) });
  assert.equal(retried.status, 0, `stderr: ${retried.stderr}`);
  assert.match(retried.stderr, /retry 1/);
  assert.match(retried.stdout, /"decision": "yes"/);
  const retriedUsage = await usageEvents(retry.dir);
  assert.equal(retriedUsage.length, 2);
  assert.deepEqual(retriedUsage.map((event) => event.attempt), [1, 2]);
  assert.equal(new Set(retriedUsage.map((event) => event.attemptId)).size, 2);

  const plainFile = join(retry.dir, 'plain.xml');
  await writeFile(plainFile, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' output='${schema}'>judge</step></workflow>`);
  const plain = spawnSync(process.execPath, [cli, 'exec', plainFile], { encoding: 'utf8', timeout: 20000, cwd: retry.dir, env: cliEnv(retry) });
  assert.notEqual(plain.status, 0);
  assert.match(plain.stderr, /invalid JSON/);
  assert.doesNotMatch(plain.stderr, /retry 1/);

  const rejected = join(retry.dir, 'rejected.xml');
  await writeFile(rejected, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' retry="0" output='${schema}'>judge</step></workflow>`);
  const invalid = spawnSync(process.execPath, [cli, 'validate', rejected], { encoding: 'utf8', timeout: 20000, cwd: retry.dir, env: cliEnv(retry) });
  assert.notEqual(invalid.status, 0);

  const embedded = await fakeCliDir('json-embedded');
  const embeddedFile = join(embedded.dir, 'embedded.xml');
  await writeFile(embeddedFile, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}' output='${schema}'>judge</step></workflow>`);
  const once = spawnSync(process.execPath, [cli, 'exec', embeddedFile], { encoding: 'utf8', timeout: 20000, cwd: embedded.dir, env: cliEnv(embedded) });
  assert.equal(once.status, 0, `stderr: ${once.stderr}`);
  assert.doesNotMatch(once.stderr, /retry/);
  assert.equal((await usageEvents(embedded.dir)).length, 1);
});

test('a signed-out subscription CLI fails outside a terminal', async () => {
  const fake = await fakeCliDir('logged-out');
  const workflow = join(fake.dir, 'cursor.xml');
  await writeFile(workflow, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}'>hello</step></workflow>`);
  const run = spawnSync(process.execPath, [cli, 'exec', workflow], { encoding: 'utf8', timeout: 20000, cwd: fake.dir, env: cliEnv(fake) });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /not signed in/);
  assert.match(run.stderr, /agent login/);
  const log = await readFile(fake.log, 'utf8');
  assert.doesNotMatch(log, /"login"/);
});

test('a terminal run logs in and then continues', async () => {
  const fake = await fakeCliDir('login');
  const workflow = join(fake.dir, 'cursor.xml');
  await writeFile(workflow, `<workflow><step name="ask" executor="llm" config='{"model":"cursor"}'>hello</step></workflow>`);
  const env = cliEnv(fake);
  const run = spawnSync('python3', ['-c', `
import os, pty, sys
os.chdir(sys.argv[1])
raise SystemExit(pty.spawn([sys.argv[2], sys.argv[3], "exec", sys.argv[4]]) >> 8)
`, fake.dir, process.execPath, cli, workflow], { encoding: 'utf8', timeout: 20000, env });
  assert.equal(run.status, 0, `stderr: ${run.stderr}\nstdout: ${run.stdout}`);
  assert.match(run.stdout, /cursor-ok/);
  const log = await readFile(fake.log, 'utf8');
  assert.match(log, /agent "login"/);
  assert.match(log, /"--print"/);
});

async function usageEvents(dir) {
  const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
  const events = [];
  for (const name of names) {
    const text = await readFile(join(dir, '.workflow', name), 'utf8');
    for (const line of text.trim().split('\n')) events.push(JSON.parse(line));
  }
  return events.filter((event) => event.type === 'usage').map((event) => ({ ...event, ...event.payload }));
}

test('token usage is normalized for every LLM backend', () => {
  assert.deepEqual(tokenUsageFromGateway({ prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } }), {
    inputTokens: 10, outputTokens: 4, totalTokens: 14, cachedInputTokens: 2, reasoningTokens: 1,
  });
  assert.deepEqual(tokenUsageFromCursor({ inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 1 }), {
    inputTokens: 11, outputTokens: 7, cachedInputTokens: 4, totalTokens: 22,
  });
  assert.equal(tokenUsageFromClaude({ modelUsage: { 'claude-sonnet': { inputTokens: 3, outputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 0 } } }).totalTokens, 6);
  assert.equal(tokenUsageFromCodexStdout('{"type":"token_count","info":{"total_token_usage":{"input_tokens":9,"cached_input_tokens":4,"output_tokens":6,"total_tokens":19}}}\n').totalTokens, 19);
});

test('a step log records its scope and duration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-log-'));
  const workflow = join(dir, 'scoped.xml');
  await writeFile(workflow, `<workflow>
    <input name="label">"kept"</input>
    <scope name="box">
      <step name="read" executor="code">export default (wf) => wf.input("label")</step>
      <exit>false</exit>
    </scope>
    <goto target="/after">false</goto>
    <step name="after" executor="code">export default () => 1</step>
  </workflow>`);
  const run = invoke('exec', workflow, dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '1\n');
  const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
  const events = (await readFile(join(dir, '.workflow', names[0]), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const start = (kind, name) => events.find((event) => event.type === 'cell-start' && event.payload.kind === kind && (name === undefined || event.payload.name === name || event.payload.cell === name));
  const end = (kind, name) => events.find((event) => event.type === 'cell-end' && event.payload.kind === kind && (name === undefined || event.payload.name === name || event.payload.cell === name));
  assert.equal(start('input', 'label').payload.scope, '/');
  assert.equal(typeof end('input', 'label').payload.duration, 'number');
  assert.equal(start('code', 'read').payload.scope, '/box');
  assert.equal(end('code', 'read').payload.scope, '/box');
  assert.equal(typeof end('code', 'read').payload.duration, 'number');
  assert.equal(start('exit').payload.scope, '/box');
  assert.equal(typeof end('exit').payload.duration, 'number');
  assert.equal(start('goto').payload.scope, '/');
  assert.equal(typeof end('goto').payload.duration, 'number');
  assert.equal(start('code', 'after').payload.scope, '/');
  assert.equal(end('code', 'after').payload.cell, 'after');
});

test('a code cell stops at its timeout without committing state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-timeout-'));
  const script = `
import { NodeArtifactBuilder } from ${JSON.stringify(resolve('dist/adapters/node/artifacts.js'))};
import { buildWorkflow } from ${JSON.stringify(resolve('dist/builder/builder.js'))};
import { EnvironmentManager } from ${JSON.stringify(resolve('dist/resources/manager.js'))};
import { resolveResources } from ${JSON.stringify(resolve('dist/resources/resolver.js'))};
import { WorkflowContext } from ${JSON.stringify(resolve('dist/runtime/context.js'))};
import { EventPublisher } from ${JSON.stringify(resolve('dist/events/publisher.js'))};
import { ExecutorRegistry } from ${JSON.stringify(resolve('dist/runtime/registry.js'))};
import { Runtime } from ${JSON.stringify(resolve('dist/runtime/session.js'))};
import { CodeExecutor } from ${JSON.stringify(resolve('dist/executors/code.js'))};
import { createNodeWorker } from ${JSON.stringify(resolve('dist/adapters/node/worker.js'))};
import { WorkerManager } from ${JSON.stringify(resolve('dist/workers/manager.js'))};
const environment = await new EnvironmentManager().prepare(resolveResources({ lang: 'javascript' }));
const hang = {
  type: 'step',
  identity: { path: '/box/hang', scopes: ['box'], name: 'hang', index: 0 },
  name: 'hang',
  executor: 'code',
  content: 'export default function (wf) { wf.setState("n", 1); return new Promise(() => { setInterval(() => {}, 1000); }); }',
  config: { executor: 'code' },
  timeout: 200,
  static: false,
};
const build = await buildWorkflow({
  type: 'workflow',
  identity: { path: '/', scopes: [], index: 0 },
  lang: 'javascript',
  mode: 'sequential',
  nodes: [hang],
}, environment, new NodeArtifactBuilder(environment));
const wf = new WorkflowContext([]);
const events = new EventPublisher('timeout-run');
const workers = new WorkerManager(() => createNodeWorker(environment), events);
const registry = new ExecutorRegistry();
registry.register(new CodeExecutor(environment, build, workers));
const runtime = new Runtime(wf, events, registry, { evaluate: async () => undefined });
let message = '';
try {
  await runtime.invokeStep(hang);
} catch (error) {
  message = error.message;
}
await workers.close();
console.log(JSON.stringify({ message, state: wf.getState('n', ['box']) ?? null }));
`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, `stderr: ${run.stderr}\nstdout: ${run.stdout}`);
  const out = JSON.parse(run.stdout);
  assert.match(out.message, /timed out after 200ms/);
  assert.equal(out.state, null);
});

test('alias records a workflow and run executes that workflow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-alias-'));
  await mkdir(join(dir, 'commands'));
  const tool = join(dir, 'commands', 'check.xml');
  await writeFile(tool, `<workflow><step name="see" executor="code"><![CDATA[export default (wf) => wf.args().join("|") || "none"]]></step></workflow>`);
  const target = join(dir, 'jobs.xml');
  await writeFile(target, `<workflow><step name="job" executor="code">export default () => 1</step></workflow>`);

  const set = spawnSync(process.execPath, [cli, 'alias', 'check', 'commands/check.xml'], { encoding: 'utf8', cwd: dir });
  assert.equal(set.status, 0, set.stderr);
  assert.equal(set.stdout, 'Alias check: commands/check.xml\n');
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'orcell.commands.json'), 'utf8')), { check: 'commands/check.xml' });

  const run = spawnSync(process.execPath, [cli, 'run', 'check', 'jobs.xml', '--limit', '2'], { encoding: 'utf8', cwd: dir });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'jobs.xml|--limit|2\n');
  const bare = spawnSync(process.execPath, [cli, 'run', 'check'], { encoding: 'utf8', cwd: dir });
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(bare.stdout, 'none\n');

  const badName = spawnSync(process.execPath, [cli, 'alias', 'a/b', tool], { encoding: 'utf8', cwd: dir });
  assert.equal(badName.status, 2);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'orcell.commands.json'), 'utf8')), { check: 'commands/check.xml' });

  const missing = spawnSync(process.execPath, [cli, 'alias', 'gone', join(dir, 'missing.xml')], { encoding: 'utf8', cwd: dir });
  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'orcell.commands.json'), 'utf8')), { check: 'commands/check.xml' });

  const outside = await mkdtemp(join(tmpdir(), 'orcell-alias-outside-'));
  const outsideTool = join(outside, 'tool.xml');
  await writeFile(outsideTool, `<workflow><step name="see" executor="code">export default () => "out"</step></workflow>`);
  const external = spawnSync(process.execPath, [cli, 'alias', 'out', outsideTool], { encoding: 'utf8', cwd: dir });
  assert.equal(external.status, 0, external.stderr);
  const saved = JSON.parse(await readFile(join(dir, 'orcell.commands.json'), 'utf8'));
  assert.equal(saved.out, outsideTool);
  const externalRun = spawnSync(process.execPath, [cli, 'run', 'out', 'jobs.xml'], { encoding: 'utf8', cwd: dir });
  assert.equal(externalRun.status, 0, externalRun.stderr);
  assert.equal(externalRun.stdout, 'out\n');

  assert.equal(spawnSync(process.execPath, [cli, 'run', 'missing', target], { encoding: 'utf8', cwd: dir }).status, 2);

  await writeFile(join(dir, 'orcell.commands.json'), '{');
  const broken = spawnSync(process.execPath, [cli, 'run', 'check', target], { encoding: 'utf8', cwd: dir });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /not valid JSON/);
});

test('fmt indents code with its tag and keeps the workflow runnable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-fmt-'));
  const fmt = resolve('examples/fmt.xml');
  const source = join(dir, 'count.xml');
  await writeFile(source, `<?xml version="1.0" encoding="UTF-8"?>
<workflow env="javascript"><scope name="box"><step name="count" executor="code"><![CDATA[
export default function () {
  return 2;
}
]]></step></scope></workflow>
`);
  const first = spawnSync(process.execPath, [cli, 'exec', fmt, source], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /<workflow/);
  const formatted = await readFile(source, 'utf8');
  assert.match(formatted, /<step name="count" executor="code"><!\[CDATA\[\n {6}export default function \(\) \{\n {8}return 2;\n {6}\}\n {4}\]\]><\/step>/);
  assert.doesNotMatch(formatted, /CDATA\[\nexport default/);
  const second = spawnSync(process.execPath, [cli, 'exec', fmt, source], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(await readFile(source, 'utf8'), formatted);
  assert.equal(invoke('validate', source, dir).status, 0);
  const run = invoke('exec', source, dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '2\n');

  const relative = join(dir, 'rel.xml');
  await writeFile(relative, `<workflow><step name="n" executor="code">export default () => "kept"</step></workflow>`);
  const fromCwd = spawnSync(process.execPath, [cli, 'exec', fmt, 'rel.xml'], {
    encoding: 'utf8', cwd: dir, timeout: 20000, env: { ...process.env, PWD: '/tmp' },
  });
  assert.equal(fromCwd.status, 0, fromCwd.stderr);
  const relText = await readFile(relative, 'utf8');
  assert.match(relText, /<step name="n" executor="code">export default \(\) => "kept";?<\/step>/);
  assert.equal(invoke('exec', relative, dir).stdout, 'kept\n');

  const spaced = join(dir, 'spaced.xml');
  await writeFile(spaced, `<?xml version="1.0" encoding="UTF-8"?>
<workflow>
  <description static="true">hello    there</description>
  <step name="pad" executor="code"><![CDATA[
export default function () {\t


  return 2;\t
}
]]></step>
</workflow>
`);
  const spacedRun = spawnSync(process.execPath, [cli, 'exec', fmt, spaced], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(spacedRun.status, 0, spacedRun.stderr);
  const spacedText = await readFile(spaced, 'utf8');
  assert.match(spacedText, /<description static="true">hello there<\/description>/);
  assert.match(spacedText, / {4}export default function \(\) \{\n {6}return 2;\n/);
  assert.doesNotMatch(spacedText, /CDATA\[\nexport default/);
  assert.doesNotMatch(spacedText, /[ \t]+$/m);
  assert.equal(invoke('exec', spaced, dir).stdout, '2\n');

  const noted = join(dir, 'noted.xml');
  await writeFile(noted, `<workflow>
    <input name="label"><comment-start id="in"/>"kept"<comment-end id="in">not expression</comment-end></input>
    <step name="after" executor="code">export default (wf) => wf.input("label")</step>
  </workflow>`);
  const notedRun = spawnSync(process.execPath, [cli, 'exec', fmt, noted], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(notedRun.status, 0, notedRun.stderr);
  assert.equal(invoke('validate', noted, dir).status, 0);
  assert.equal(invoke('exec', noted, dir).stdout, 'kept\n');

  const wide = join(dir, 'wide.xml');
  await writeFile(wide, `<?xml version="1.0" encoding="UTF-8"?>
<workflow>
  <description static="true">one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty</description>
  <step name="judge" executor="llm" config='{"model":"openai/gpt-4.1-mini","key":"env:AI_GATEWAY_API_KEY","maxOutputTokens":256,"temperature":0.2}' output='{"type":"object","properties":{"decision":{"type":"string"},"reason":{"type":"string"}},"required":["decision","reason"],"additionalProperties":false}'>Return a JSON object with decision and reason. This sentence is deliberately long so the formatter wraps it beside the prompt tag. Job: {{ wf.getReturn("fetch").job }}</step>
</workflow>
`);
  const wideRun = spawnSync(process.execPath, [cli, 'exec', fmt, wide], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(wideRun.status, 0, wideRun.stderr);
  const wideText = await readFile(wide, 'utf8');
  assert.match(wideText, /<description static="true"><!\[CDATA\[\n {4}one two/);
  assert.match(wideText, /<step\n {4}name="judge"\n/);
  assert.match(wideText, /output='/);
  assert.doesNotMatch(wideText, /\{\{[^}]*\n/);
  assert.ok(wideText.split('\n').every((line) => line.includes("config='") || line.includes("output='") || line.length <= 80), wideText);
  const wideAgain = spawnSync(process.execPath, [cli, 'exec', fmt, wide], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(wideAgain.status, 0, wideAgain.stderr);
  assert.equal(await readFile(wide, 'utf8'), wideText);
  assert.equal(invoke('validate', wide, dir).status, 0);
});

test('an AI Gateway model still requires its API key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-test-'));
  const workflow = join(dir, 'gateway.xml');
  await writeFile(workflow, `<workflow><step name="ask" executor="llm" config='{"model":"openai/gpt-4.1-mini"}'>hello</step></workflow>`);
  const env = { ...process.env };
  delete env.AI_GATEWAY_API_KEY;
  const run = spawnSync(process.execPath, [cli, 'exec', workflow], { encoding: 'utf8', timeout: 20000, cwd: dir, env });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Missing API key environment variable: AI_GATEWAY_API_KEY/);
});
