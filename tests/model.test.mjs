import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkflow, validateWorkflow } from '../dist/xml/workflow.js';
import { validateWorkflowSemantics } from '../dist/core/semantic.js';
import {
  collectContainerInputs,
  collectWorkflowInputs,
  findNestedContainer,
  findStep,
  walkWorkflowContainers,
  walkWorkflowNodes,
} from '../dist/core/container.js';
import { resolveReturnPath } from '../dist/runtime/path.js';
import { resolveResources } from '../dist/resources/resolver.js';
import { collectBuildUnits } from '../dist/builder/collect.js';
import { describeProgram } from '../dist/generator/javascript.js';

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-model-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return file;
}

test('parser keeps nested scopes and maps code and llm to one step model', async () => {
  const file = await writeWorkflow('nested.xml', `<workflow env="typescript" dependencies='{"left-pad":"1.3.0"}'>
    <description static="true">Root note.</description>
    <step name="root" static="true" executor="code">export default () => 1</step>
    <scope name="outer">
      <step name="ask" executor="llm" config='{"model":"openai/gpt-4.1-mini","key":"env:AI_GATEWAY_API_KEY","maxOutputTokens":128,"temperature":0.2,"reasoningEffort":"low"}' output='{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}' retry="2">Judge {{ wf.getReturn("/root") }}</step>
      <scope name="inner">
        <step name="deep" executor="code">export default () => 3</step>
      </scope>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.equal(workflow.root.type, 'workflow');
  assert.equal(workflow.root.mode, 'sequential');
  assert.equal(workflow.environment.lang, 'typescript');
  assert.equal(workflow.environment.dependencies, '{"left-pad":"1.3.0"}');
  assert.equal(workflow.root.identity.path, '/');
  assert.deepEqual(workflow.root.identity.scopes, []);
  assert.equal(workflow.root.identity.name, undefined);
  assert.equal(workflow.root.trigger, 'cli');
  assert.deepEqual(workflow.root.triggerConfig, {});
  assert.equal(workflow.root.runs, 1);
  assert.equal(workflow.root.nodes[0].type, 'description');
  assert.equal(workflow.root.nodes[0].text, 'Root note.');
  assert.equal(workflow.root.nodes[0].static, true);

  const root = workflow.root.nodes[1];
  assert.equal(root.type, 'step');
  assert.equal(root.executor, 'code');
  assert.equal(root.config.executor, 'code');
  assert.equal(root.content, 'export default () => 1');
  assert.equal(root.static, true);
  assert.equal(root.identity.path, '/root');
  assert.deepEqual(root.identity.scopes, []);
  assert.equal(root.output, undefined);
  assert.equal(root.retry, undefined);

  const outer = workflow.root.nodes[2];
  assert.equal(outer.type, 'scope');
  assert.equal(outer.mode, 'sequential');
  assert.equal(outer.identity.path, '/outer');
  assert.deepEqual(outer.identity.scopes, []);
  assert.equal(outer.trigger, 'immediate');
  assert.deepEqual(outer.triggerConfig, {});
  assert.equal(outer.nodes.length, 2);

  const ask = outer.nodes[0];
  assert.equal(ask.type, 'step');
  assert.equal(ask.executor, 'llm');
  assert.equal(ask.content, 'Judge {{ wf.getReturn("/root") }}');
  assert.deepEqual(ask.config, {
    executor: 'llm',
    model: 'openai/gpt-4.1-mini',
    key: 'env:AI_GATEWAY_API_KEY',
    maxOutputTokens: 128,
    temperature: 0.2,
    reasoningEffort: 'low',
  });
  assert.deepEqual(ask.output, { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } });
  assert.deepEqual(ask.retry, { retries: 2 });
  assert.equal(ask.identity.path, '/outer/ask');
  assert.deepEqual(ask.identity.scopes, ['outer']);

  const inner = outer.nodes[1];
  assert.equal(inner.type, 'scope');
  assert.equal(inner.identity.path, '/outer/inner');
  assert.deepEqual(inner.identity.scopes, ['outer']);
  const deep = inner.nodes[0];
  assert.equal(deep.type, 'step');
  assert.equal(deep.executor, 'code');
  assert.equal(deep.identity.path, '/outer/inner/deep');
  assert.deepEqual(deep.identity.scopes, ['outer', 'inner']);
  assert.equal(typeof deep.identity.source.line, 'number');
});

test('parser keeps input, goto, and exit as independent nodes', async () => {
  const file = await writeWorkflow('control.xml', `<workflow>
    <input name="label">"kept"</input>
    <goto target="/after">false</goto>
    <scope name="box">
      <input name="inside">1</input>
      <exit stop="all">false</exit>
      <step name="keep" executor="code">export default () => 1</step>
    </scope>
    <exit>true</exit>
    <step name="after" executor="code">export default () => 2</step>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.deepEqual(workflow.root.nodes.map((node) => node.type), ['input', 'goto', 'scope', 'exit', 'step']);
  assert.equal(workflow.root.nodes[0].name, 'label');
  assert.equal(workflow.root.nodes[0].expression, '"kept"');
  assert.equal(workflow.root.nodes[0].identity.path, '/label');
  assert.equal(workflow.root.nodes[1].target, '/after');
  assert.equal(workflow.root.nodes[1].condition, 'false');
  assert.equal(workflow.root.nodes[1].identity.path, '/');
  assert.equal(workflow.root.nodes[1].identity.name, undefined);
  const box = workflow.root.nodes[2];
  assert.equal(box.nodes[0].type, 'input');
  assert.equal(box.nodes[0].identity.path, '/box/inside');
  assert.deepEqual(box.nodes[0].identity.scopes, ['box']);
  assert.equal(box.nodes[1].type, 'exit');
  assert.equal(box.nodes[1].stop, 'all');
  assert.equal(box.nodes[1].identity.path, '/box');
  assert.equal(workflow.root.nodes[3].stop, 'scope');
});

test('comment markers and CDATA stay out of execution content', async () => {
  const file = await writeWorkflow('annotated.xml', `<workflow>
    <comment-start id="root"/>
    <step name="show" executor="code"><comment-start id="code"/><![CDATA[export default () => 2;]]><comment-end id="code">not code {{</comment-end></step>
    <step name="ask" executor="llm" config='{"model":"cursor"}' output='{"type":"string"}'><comment-start id="prompt"/>Keep <![CDATA[{{ wf.getReturn("/show") < 3 }}]]><comment-end id="prompt">not prompt</comment-end></step>
    <input name="label"><comment-start id="in"/>"kept"<comment-end id="in">not expression</comment-end></input>
    <goto target="/show"><comment-start id="go"/>false<comment-end id="go">stay</comment-end></goto>
    <exit><comment-start id="stop"/>false<comment-end id="stop">continue</comment-end></exit>
    <comment-end id="root">after</comment-end>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  const show = findStep(workflow, '/show');
  const ask = findStep(workflow, '/ask');
  const input = collectWorkflowInputs(workflow)[0];
  let goto;
  let exit;
  walkWorkflowNodes(workflow, (node) => {
    if (node.type === 'goto') goto = node;
    if (node.type === 'exit') exit = node;
  });
  assert.equal(show.content.includes('not code'), false);
  assert.match(show.content, /export default \(\) => 2;/);
  assert.equal(ask.content.includes('not prompt'), false);
  assert.equal(ask.content.includes('Keep'), true);
  assert.match(ask.content, /\{\{ wf\.getReturn\("\/show"\) < 3 \}\}/);
  assert.deepEqual(ask.output.schema, { type: 'string' });
  assert.equal(input.expression, '"kept"');
  assert.equal(goto.condition, 'false');
  assert.equal(exit.condition, 'false');
  assert.equal(workflow.root.nodes.some((node) => node.type === 'comment-start'), false);
});

test('node identity is stable and follows scope paths', async () => {
  const xml = `<workflow>
    <step name="root" executor="code">export default () => 1</step>
    <scope name="box">
      <step name="inside" executor="code">export default () => 2</step>
    </scope>
  </workflow>`;
  const file = await writeWorkflow('identity.xml', xml);
  const first = await loadWorkflow(file);
  const second = await loadWorkflow(file);
  assert.deepEqual(first.root.nodes[0].identity, second.root.nodes[0].identity);
  assert.equal(first.root.nodes[0].identity.path, '/root');
  assert.equal(first.root.nodes[1].identity.path, '/box');
  assert.equal(first.root.nodes[1].nodes[0].identity.path, '/box/inside');
  assert.equal(first.root.nodes[0].identity.source.line, 2);
  assert.equal(first.root.nodes[1].nodes[0].identity.index, 0);
});

test('semantic validation rejects names, illegal goto, and missing targets', async () => {
  const slash = await writeWorkflow('slash.xml', `<workflow><step name="a/b" executor="code">export default () => 1</step></workflow>`);
  await assert.rejects(() => validateWorkflow(slash), /not a valid path segment/);

  const missing = await writeWorkflow('missing.xml', `<workflow><step name="a" executor="code">export default () => 1</step><goto target="/missing">true</goto></workflow>`);
  await assert.rejects(() => validateWorkflow(missing), /Goto target '\/missing' was not found/);

  const nestedGoto = await writeWorkflow('nested-goto.xml', `<workflow>
    <step name="read" executor="code">export default () => 1</step>
    <scope name="loop"><goto target="/read">true</goto></scope>
  </workflow>`);
  await validateWorkflow(nestedGoto);

  const intoChild = await writeWorkflow('into-child.xml', `<workflow>
    <goto target="/box/inside">false</goto>
    <scope name="box"><step name="inside" executor="code">export default () => 1</step></scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(intoChild), /not a direct step/);

  const workflow = await loadWorkflow(await writeWorkflow('ok.xml', `<workflow><step name="a" executor="code">export default () => 1</step></workflow>`));
  workflow.root.nodes[0].identity.path = '/wrong';
  assert.throws(() => validateWorkflowSemantics(workflow), /identity path/);
});

test('workflow parses as a root container and scope parses as a nested container', async () => {
  const file = await writeWorkflow('containers.xml', `<workflow env="javascript">
    <step name="top" executor="code">export default () => 1</step>
    <scope name="box">
      <step name="inside" executor="code">export default () => 2</step>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.equal(workflow.root.type, 'workflow');
  assert.equal(workflow.root.identity.path, '/');
  assert.equal(workflow.root.identity.name, undefined);
  assert.equal('name' in workflow.root, false);
  assert.equal(workflow.root.nodes[1].type, 'scope');
  assert.equal(workflow.root.nodes[1].name, 'box');
  assert.equal(workflow.root.nodes[1].identity.path, '/box');
  assert.deepEqual(Object.keys(workflow).sort(), ['environment', 'root']);
  assert.equal('lang' in workflow, false);
  assert.equal('nodes' in workflow, false);
});

test('unified container traversal visits nested containers and keeps path identity', async () => {
  const file = await writeWorkflow('traverse.xml', `<workflow>
    <input name="rootLabel">"root"</input>
    <step name="top" executor="code">export default () => 1</step>
    <scope name="outer">
      <input name="outerLabel">"outer"</input>
      <scope name="inner">
        <input name="innerLabel">"inner"</input>
        <step name="deep" executor="code">export default () => 3</step>
      </scope>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  const containers = [];
  walkWorkflowContainers(workflow, ({ container, scopes }) => {
    containers.push({ type: container.type, path: container.identity.path, scopes: [...scopes] });
  });
  assert.deepEqual(containers, [
    { type: 'workflow', path: '/', scopes: [] },
    { type: 'scope', path: '/outer', scopes: ['outer'] },
    { type: 'scope', path: '/outer/inner', scopes: ['outer', 'inner'] },
  ]);

  const nodePaths = [];
  walkWorkflowNodes(workflow, (node) => nodePaths.push(node.identity.path));
  assert.deepEqual(nodePaths, ['/rootLabel', '/top', '/outer', '/outer/outerLabel', '/outer/inner', '/outer/inner/innerLabel', '/outer/inner/deep']);

  assert.equal(findStep(workflow, '/outer/inner/deep').name, 'deep');
  assert.equal(findNestedContainer(workflow, '/outer/inner').name, 'inner');
  assert.equal(resolveReturnPath('/outer/inner/deep', []), '/outer/inner/deep');
  assert.equal(resolveReturnPath('deep', ['outer', 'inner']), '/outer/inner/deep');
  assert.equal(resolveReturnPath('../deep', ['outer', 'inner']), '/outer/deep');
});

test('root and nested container inputs stay on their own container', async () => {
  const file = await writeWorkflow('inputs.xml', `<workflow>
    <input name="rootLabel">"root"</input>
    <scope name="box">
      <input name="boxLabel">"box"</input>
      <step name="keep" executor="code">export default (wf) => [wf.input("rootLabel"), wf.input("boxLabel")].join(",")</step>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.deepEqual(collectContainerInputs(workflow.root).map((node) => node.name), ['rootLabel']);
  assert.deepEqual(collectContainerInputs(findNestedContainer(workflow, '/box')).map((node) => node.name), ['boxLabel']);
  assert.deepEqual(collectWorkflowInputs(workflow).map((node) => node.identity.path), ['/rootLabel', '/box/boxLabel']);
});

test('environment configuration stays separate from the container tree', async () => {
  const file = await writeWorkflow('env.xml', `<workflow env="typescript@20.11.1" dependencies='{"left-pad":"1.3.0"}'>
    <scope name="box">
      <step name="inside" executor="code">export default () => 1</step>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.deepEqual(workflow.environment, {
    lang: 'typescript',
    version: '20.11.1',
    dependencies: '{"left-pad":"1.3.0"}',
  });
  assert.equal('lang' in workflow.root, false);
  assert.equal('dependencies' in workflow.root, false);
  assert.equal('environment' in workflow.root.nodes[0], false);
  const requirements = resolveResources(workflow.environment);
  assert.equal(requirements.language, 'typescript');
  assert.equal(requirements.resolvedRuntime, 'node@20.11.1');
  assert.deepEqual(requirements.dependencies, { 'left-pad': '1.3.0' });
});

test('semantic validation, artifact collection, and program description handle nested containers', async () => {
  const file = await writeWorkflow('nested-build.xml', `<workflow>
    <step name="top" executor="code">export default () => 1</step>
    <scope name="outer">
      <step name="mid" executor="code">export default () => 2</step>
      <scope name="inner">
        <step name="deep" executor="code">export default () => 3</step>
      </scope>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  validateWorkflowSemantics(workflow);
  const collected = collectBuildUnits(workflow);
  assert.deepEqual(collected.code.map((cell) => cell.identity.path), ['/top', '/outer/mid', '/outer/inner/deep']);
  const described = describeProgram(workflow);
  assert.deepEqual(described.nodes.map((node) => node.nodeId), ['/top', '/outer/mid', '/outer/inner/deep']);
  assert.deepEqual(described.nodes.map((node) => node.scope), ['/', '/outer', '/outer/inner']);
});
