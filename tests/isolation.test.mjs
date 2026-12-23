import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NodeArtifactBuilder } from '../dist/adapters/node/artifacts.js';
import { NodeExpressionEvaluator } from '../dist/adapters/node/expression.js';
import { createNodeWorker } from '../dist/adapters/node/worker.js';
import { buildWorkflow } from '../dist/builder/builder.js';
import { loadOrGenerateProgram } from '../dist/generator/cache.js';
import { EnvironmentManager } from '../dist/resources/manager.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { interpolatePrompt } from '../dist/runtime/expressions.js';
import { invokeStep } from '../dist/runtime/invoke.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { WorkerManager } from '../dist/workers/manager.js';
import { loadWorkflow, validateWorkflow } from '../dist/xml/workflow.js';
import { buildWorkflowFile } from '../dist/app.js';

const cli = resolve('dist/cli.js');

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-isolation-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
}

function invoke(args, cwd, timeout = 20000) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd, timeout });
}

test('isolated defaults to false and rejects invalid or workflow attributes', async () => {
  const omitted = await writeWorkflow('default.xml', `<workflow>
    <scope name="box">
      <step name="inside" executor="code">export default () => 1</step>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(omitted.file);
  assert.equal(workflow.root.nodes[0].isolated, false);

  const explicit = await writeWorkflow('false.xml', `<workflow>
    <scope name="box" isolated="false">
      <step name="inside" executor="code">export default () => 1</step>
    </scope>
    <output>wf.getReturn("/box/inside")</output>
  </workflow>`);
  assert.equal((await loadWorkflow(explicit.file)).root.nodes[0].isolated, false);
  const run = invoke(['exec', explicit.file], explicit.dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '1\n');

  const enabled = await writeWorkflow('true.xml', `<workflow>
    <scope name="box" isolated="true">
      <step name="inside" executor="code">export default () => 1</step>
      <output>wf.getReturn("inside")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  assert.equal((await loadWorkflow(enabled.file)).root.nodes[0].isolated, true);

  const invalid = await writeWorkflow('bad.xml', `<workflow>
    <scope name="box" isolated="maybe">
      <step name="inside" executor="code">export default () => 1</step>
    </scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(invalid.file), /XML\/XSD validation failed/);

  const root = await writeWorkflow('root.xml', `<workflow isolated="true">
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(root.file), /XML\/XSD validation failed/);
});

test('isolated input evaluates in the parent and output evaluates internally', async () => {
  const { dir, file } = await writeWorkflow('boundary.xml', `<workflow>
    <step name="fetch" executor="code">export default () => 100</step>
    <scope name="calculate" isolated="true">
      <input name="price">wf.getReturn("/fetch")</input>
      <step name="tax" executor="code"><![CDATA[export default (wf) => wf.input("price") * 0.05]]></step>
      <output>wf.getReturn("tax")</output>
    </scope>
    <output>wf.getReturn("/calculate")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '5\n');
});

test('isolated containers cannot read or write external state', async () => {
  const { dir, file } = await writeWorkflow('state.xml', `<workflow>
    <step name="seed" executor="code"><![CDATA[export default (wf) => { wf.setState("secret", 9); return 1; }]]></step>
    <scope name="box" isolated="true">
      <step name="peek" executor="code"><![CDATA[export default (wf) => {
        wf.setState("local", 3);
        try { wf.setState("../secret", 1); return "wrote"; } catch { return [wf.getState("secret"), wf.getState("../secret"), wf.getState("/secret")]; }
      }]]></step>
      <output>wf.getReturn("peek")</output>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => {
      let hidden;
      try { hidden = wf.getState("/box/local"); } catch (error) { hidden = error.message; }
      return [wf.getState("secret"), hidden, wf.getReturn("/box")];
    }]]></step>
    <output>JSON.stringify(wf.getReturn("/after"))</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result[0], 9);
  assert.match(result[1], /outside this scope/);
  assert.deepEqual(result[2], [null, null, null]);
});

test('isolated containers cannot read external returns, history, or unnamed inputs', async () => {
  const { dir, file } = await writeWorkflow('returns.xml', `<workflow>
    <input name="price">100</input>
    <step name="fetch" executor="code">export default () => 7</step>
    <scope name="box" isolated="true">
      <input name="copied">wf.getReturn("/fetch")</input>
      <step name="peek" executor="code"><![CDATA[export default (wf) => [
        wf.getReturn("/fetch"),
        wf.getReturn("../fetch"),
        wf.getReturns("/fetch").length,
        wf.input("price"),
        wf.input("copied"),
      ]]]></step>
      <output>wf.getReturn("peek")</output>
    </scope>
    <output>JSON.stringify(wf.getReturn("/box"))</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [null, null, 0, null, 7]);
});

test('parent cannot read isolated internals except a committed output', async () => {
  const { dir, file } = await writeWorkflow('export.xml', `<workflow>
    <scope name="box" isolated="true">
      <input name="label">"in"</input>
      <step name="inside" executor="code"><![CDATA[export default (wf) => { wf.setState("hidden", 4); return 8; }]]></step>
      <output>wf.getReturn("inside")</output>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => {
      let hidden;
      try { hidden = wf.getState("/box/hidden"); } catch (error) { hidden = error.message; }
      return [
        wf.getReturn("/box"),
        wf.getReturn("/box/inside"),
        wf.getReturns("/box/inside").length,
        wf.input("label"),
        hidden,
      ];
    }]]></step>
    <output>JSON.stringify(wf.getReturn("/after"))</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual(result.slice(0, 4), [8, null, 0, null]);
  assert.match(result[4], /outside this scope/);
});

test('nested isolation is recursive and a non-isolated child inherits the nearest boundary', async () => {
  const { dir, file } = await writeWorkflow('nested.xml', `<workflow>
    <step name="outer" executor="code"><![CDATA[export default (wf) => { wf.setState("root", 1); return 11; }]]></step>
    <scope name="A" isolated="true">
      <input name="fromRoot">wf.getReturn("/outer")</input>
      <step name="keep" executor="code"><![CDATA[export default (wf) => { wf.setState("a", 2); return wf.input("fromRoot"); }]]></step>
      <scope name="B">
        <step name="seeA" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/A/keep"), wf.getState("../a"), wf.getReturn("/outer"), wf.getState("/root")]]]></step>
        <scope name="C" isolated="true">
          <input name="fromB">wf.getReturn("/A/B/seeA")</input>
          <step name="seeC" executor="code"><![CDATA[export default (wf) => [wf.input("fromB")[0], wf.getReturn("/A/keep"), wf.getReturn("/outer")]]]></step>
          <output>wf.getReturn("seeC")</output>
        </scope>
        <output>wf.getReturn("/A/B/C")</output>
      </scope>
      <output>wf.getReturn("/A/B")</output>
    </scope>
    <step name="done" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/A"), wf.getReturn("/A/B"), wf.getReturn("/A/B/C"), wf.getReturn("/A/keep"), wf.getReturn("/A/B/seeA")]]]></step>
    <output>JSON.stringify(wf.getReturn("/done"))</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [[11, null, null], null, null, null, null]);
});

test('worker snapshot filters isolated data and host validates state commits', async () => {
  const wf = new WorkflowContext([]);
  wf.setState('secret', 9);
  wf.recordReturn('/fetch', 7);
  wf.recordInput('price', 100);
  wf.enterIsolation(['box']);
  wf.recordInput('copied', 7);
  wf.sealIsolation();
  const snapshot = wf.snapshot(['box']);
  assert.deepEqual(snapshot.states[0], {});
  assert.equal(snapshot.returns['/fetch'], undefined);
  assert.equal(snapshot.inputs.price, undefined);
  assert.equal(snapshot.inputs.copied, 7);
  snapshot.inputs.copied = 1;
  assert.equal(wf.input('copied'), 7);

  const registry = new ExecutorRegistry();
  registry.register({
    kind: 'fake',
    validate() {},
    async execute() {
      return { value: 1, changes: { '../secret': 3 } };
    },
  });
  await assert.rejects(
    () => invokeStep({
      type: 'step',
      identity: { path: '/box/work', scopes: ['box'], name: 'work', index: 0 },
      name: 'work',
      executor: 'fake',
      content: 'unused',
      config: { executor: 'fake' },
      static: false,
    }, { wf, events: new EventPublisher('iso-commit'), registry }),
    /invalid state key/,
  );
  assert.equal(wf.getState('secret'), undefined);

  assert.throws(() => wf.commit({ n: 1 }, []), /outside this isolation boundary/);
  wf.leaveIsolation(['box']);
});

test('llm prompt interpolation and expressions honor the isolation boundary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-iso-prompt-'));
  const environment = await new EnvironmentManager(undefined, join(dir, '.workflow')).prepare(resolveResources({ lang: 'javascript' }));
  const expressions = [
    'wf.getReturn("/fetch")',
    'wf.getState("../secret")',
    'wf.input("price")',
    'wf.input("copied")',
    'wf.getReturn("/box/inside")',
  ];
  const workflow = {
    environment: { lang: 'javascript' },
    root: {
      type: 'workflow',
      identity: { path: '/', scopes: [], index: 0 },
      mode: 'sequential',
      nodes: expressions.map((expression, index) => ({
        type: 'input',
        identity: { path: '/', scopes: [], name: `e${index}`, index },
        name: `e${index}`,
        expression,
      })),
    },
  };
  const build = await buildWorkflow(workflow, environment, new NodeArtifactBuilder(environment), join(dir, '.workflow'));
  const workers = new WorkerManager(() => createNodeWorker(environment));
  const evaluator = new NodeExpressionEvaluator(environment, build, workers);
  const wf = new WorkflowContext([]);
  wf.setState('secret', 9);
  wf.recordReturn('/fetch', 7);
  wf.recordInput('price', 100);
  wf.enterIsolation(['box']);
  wf.recordInput('copied', 7);
  wf.sealIsolation();
  wf.recordReturn('/box/inside', 8);
  try {
    await assert.rejects(() => interpolatePrompt('{{ wf.getReturn("/fetch") }}', wf, evaluator, ['box']), /undefined/);
    await assert.rejects(() => interpolatePrompt('{{ wf.getState("../secret") }}', wf, evaluator, ['box']), /undefined/);
    await assert.rejects(() => interpolatePrompt('{{ wf.input("price") }}', wf, evaluator, ['box']), /undefined/);
    assert.equal(await interpolatePrompt('{{ wf.input("copied") }}', wf, evaluator, ['box']), '7');
    assert.equal(await evaluator.evaluate('wf.getReturn("/box/inside")', wf, ['box']), 8);
  } finally {
    await workers.close();
  }
});

test('isolated values do not share mutable object references across the boundary', async () => {
  const { dir, file } = await writeWorkflow('clone.xml', `<workflow>
    <input name="payload">({ n: 1 })</input>
    <scope name="calc" isolated="true">
      <input name="copied">wf.input("payload")</input>
      <step name="mutate" executor="code"><![CDATA[export default (wf) => { const value = wf.input("copied"); value.n = 9; return value; }]]></step>
      <output>wf.getReturn("mutate")</output>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => [wf.input("payload").n, wf.getReturn("/calc").n]]]></step>
    <output>JSON.stringify(wf.getReturn("/after"))</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [1, 9]);

  const wf = new WorkflowContext([]);
  const shared = { n: 1 };
  wf.recordInput('payload', shared);
  wf.enterIsolation(['calc']);
  wf.recordInput('copied', shared);
  wf.sealIsolation();
  shared.n = 5;
  assert.equal(wf.input('copied').n, 1);
  wf.leaveIsolation(['calc']);
  assert.equal(wf.input('payload').n, 5);
});

test('root implicit return does not leak isolated step results', async () => {
  const { dir, file } = await writeWorkflow('implicit.xml', `<workflow>
    <step name="keep" executor="code">export default () => 4</step>
    <scope name="box" isolated="true">
      <step name="hidden" executor="code">export default () => 99</step>
    </scope>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '4\n');
});

test('isolated output failure does not commit a successful return', async () => {
  const { dir, file } = await writeWorkflow('fail.xml', `<workflow>
    <scope name="box" isolated="true">
      <step name="inside" executor="code">export default () => 8</step>
      <output>undefined</output>
    </scope>
    <step name="after" executor="code">export default () => 1</step>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Output returned undefined|undefined/);
});

test('non-isolated nested containers keep prior state, input, and return visibility', async () => {
  const { dir, file } = await writeWorkflow('open.xml', `<workflow>
    <input name="price">100</input>
    <step name="fetch" executor="code"><![CDATA[export default (wf) => { wf.setState("secret", 9); return 7; }]]></step>
    <scope name="box">
      <step name="peek" executor="code"><![CDATA[export default (wf) => [wf.getState("../secret"), wf.getReturn("/fetch"), wf.input("price")]]]></step>
    </scope>
    <output>JSON.stringify(wf.getReturn("/box/peek"))</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [9, 7, 100]);
});

test('isolated programs change identity, run directly, and reuse the environment cache', async () => {
  const first = await writeWorkflow('id-a.xml', `<workflow>
    <scope name="box">
      <step name="inside" executor="code">export default () => 3</step>
    </scope>
    <output>wf.getReturn("/box/inside")</output>
  </workflow>`);
  const openWorkflow = await loadWorkflow(first.file);
  const environment = await new EnvironmentManager(undefined, join(first.dir, '.workflow')).prepare(resolveResources(openWorkflow.environment));
  const openBuild = await buildWorkflow(openWorkflow, environment, new NodeArtifactBuilder(environment), join(first.dir, '.workflow'));
  const openProgram = await loadOrGenerateProgram({
    workflow: openWorkflow, build: openBuild, environment, workflowPath: first.file, version: null, cacheRoot: join(first.dir, '.workflow'),
  });

  await writeFile(first.file, `<workflow>
    <scope name="box" isolated="true">
      <step name="inside" executor="code">export default () => 3</step>
      <output>wf.getReturn("inside")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const isolatedWorkflow = await loadWorkflow(first.file);
  const isolatedBuild = await buildWorkflow(isolatedWorkflow, environment, new NodeArtifactBuilder(environment), join(first.dir, '.workflow'));
  const isolatedProgram = await loadOrGenerateProgram({
    workflow: isolatedWorkflow, build: isolatedBuild, environment, workflowPath: first.file, version: null, cacheRoot: join(first.dir, '.workflow'),
  });
  assert.notEqual(isolatedProgram.identity, openProgram.identity);
  assert.match(isolatedProgram.source, /runtime\.sealIsolation/);
  assert.match(isolatedProgram.source, /enterContainer\("\/box", true\)/);

  const built = invoke(['build', first.file], first.dir);
  assert.equal(built.status, 0, built.stderr);
  const program = built.stdout.trim();
  await rm(first.file);
  const direct = spawnSync(process.execPath, [program], { encoding: 'utf8', cwd: first.dir, timeout: 20000 });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, '3\n');

  const again = await writeWorkflow('again.xml', `<workflow>
    <step name="n" executor="code">export default () => 1</step>
  </workflow>`);
  const run1 = invoke(['exec', again.file], again.dir);
  assert.equal(run1.status, 0, run1.stderr);
  const envs = await readdir(join(again.dir, '.workflow', 'environments'));
  const run2 = invoke(['exec', again.file], again.dir);
  assert.equal(run2.status, 0, run2.stderr);
  assert.deepEqual(await readdir(join(again.dir, '.workflow', 'environments')), envs);
  const product = await buildWorkflowFile(again.file);
  assert.equal(product.runtimeAbi, '8');
});
