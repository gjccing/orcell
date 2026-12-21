import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkflow, validateWorkflow } from '../dist/xml/workflow.js';
import { validateWorkflowSemantics } from '../dist/core/semantic.js';

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-model-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return file;
}

function findNode(nodes, predicate) {
  for (const node of nodes) {
    if (predicate(node)) return node;
    if (node.type === 'scope') {
      const nested = findNode(node.nodes, predicate);
      if (nested) return nested;
    }
  }
  return undefined;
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
  assert.equal(workflow.type, 'workflow');
  assert.equal(workflow.mode, 'sequential');
  assert.equal(workflow.lang, 'typescript');
  assert.equal(workflow.dependencies, '{"left-pad":"1.3.0"}');
  assert.equal(workflow.identity.path, '/');
  assert.deepEqual(workflow.identity.scopes, []);
  assert.equal(workflow.nodes[0].type, 'description');
  assert.equal(workflow.nodes[0].text, 'Root note.');
  assert.equal(workflow.nodes[0].static, true);

  const root = workflow.nodes[1];
  assert.equal(root.type, 'step');
  assert.equal(root.executor, 'code');
  assert.equal(root.config.executor, 'code');
  assert.equal(root.content, 'export default () => 1');
  assert.equal(root.static, true);
  assert.equal(root.identity.path, '/root');
  assert.deepEqual(root.identity.scopes, []);
  assert.equal(root.output, undefined);
  assert.equal(root.retry, undefined);

  const outer = workflow.nodes[2];
  assert.equal(outer.type, 'scope');
  assert.equal(outer.mode, 'sequential');
  assert.equal(outer.identity.path, '/outer');
  assert.deepEqual(outer.identity.scopes, []);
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
  assert.deepEqual(workflow.nodes.map((node) => node.type), ['input', 'goto', 'scope', 'exit', 'step']);
  assert.equal(workflow.nodes[0].name, 'label');
  assert.equal(workflow.nodes[0].expression, '"kept"');
  assert.equal(workflow.nodes[0].identity.path, '/label');
  assert.equal(workflow.nodes[1].target, '/after');
  assert.equal(workflow.nodes[1].condition, 'false');
  assert.equal(workflow.nodes[1].identity.path, '/');
  assert.equal(workflow.nodes[1].identity.name, undefined);
  const box = workflow.nodes[2];
  assert.equal(box.nodes[0].type, 'input');
  assert.equal(box.nodes[0].identity.path, '/box/inside');
  assert.deepEqual(box.nodes[0].identity.scopes, ['box']);
  assert.equal(box.nodes[1].type, 'exit');
  assert.equal(box.nodes[1].stop, 'all');
  assert.equal(box.nodes[1].identity.path, '/box');
  assert.equal(workflow.nodes[3].stop, 'scope');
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
  const show = findNode(workflow.nodes, (node) => node.type === 'step' && node.name === 'show');
  const ask = findNode(workflow.nodes, (node) => node.type === 'step' && node.name === 'ask');
  const input = findNode(workflow.nodes, (node) => node.type === 'input');
  const goto = findNode(workflow.nodes, (node) => node.type === 'goto');
  const exit = findNode(workflow.nodes, (node) => node.type === 'exit');
  assert.equal(show.content.includes('not code'), false);
  assert.match(show.content, /export default \(\) => 2;/);
  assert.equal(ask.content.includes('not prompt'), false);
  assert.equal(ask.content.includes('Keep'), true);
  assert.match(ask.content, /\{\{ wf\.getReturn\("\/show"\) < 3 \}\}/);
  assert.deepEqual(ask.output.schema, { type: 'string' });
  assert.equal(input.expression, '"kept"');
  assert.equal(goto.condition, 'false');
  assert.equal(exit.condition, 'false');
  assert.equal(workflow.nodes.some((node) => node.type === 'comment-start'), false);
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
  assert.deepEqual(first.nodes[0].identity, second.nodes[0].identity);
  assert.equal(first.nodes[0].identity.path, '/root');
  assert.equal(first.nodes[1].identity.path, '/box');
  assert.equal(first.nodes[1].nodes[0].identity.path, '/box/inside');
  assert.equal(first.nodes[0].identity.source.line, 2);
  assert.equal(first.nodes[1].nodes[0].identity.index, 0);
});

test('semantic validation rejects names, nested goto, and missing targets', async () => {
  const slash = await writeWorkflow('slash.xml', `<workflow><step name="a/b" executor="code">export default () => 1</step></workflow>`);
  await assert.rejects(() => validateWorkflow(slash), /not a valid path segment/);

  const missing = await writeWorkflow('missing.xml', `<workflow><step name="a" executor="code">export default () => 1</step><goto target="/missing">true</goto></workflow>`);
  await assert.rejects(() => validateWorkflow(missing), /Goto target '\/missing' was not found/);

  const nestedGoto = await writeWorkflow('nested-goto.xml', `<workflow>
    <step name="read" executor="code">export default () => 1</step>
    <scope name="loop"><goto target="read">true</goto></scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(nestedGoto));

  const workflow = await loadWorkflow(await writeWorkflow('ok.xml', `<workflow><step name="a" executor="code">export default () => 1</step></workflow>`));
  workflow.nodes[0].identity.path = '/wrong';
  assert.throws(() => validateWorkflowSemantics(workflow), /identity path/);
});
