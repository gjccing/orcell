import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ApplicationError, buildWorkflowFile, executeBuiltProgram, runWorkflow } from '../dist/app.js';
import { collectBuildUnits } from '../dist/builder/collect.js';
import { collectContainerOutput, findContainer } from '../dist/core/container.js';
import { EventPublisher } from '../dist/events/publisher.js';
import { replayRunEvents } from '../dist/events/replay.js';
import { loadWorkflow, validateWorkflow } from '../dist/xml/workflow.js';
import { Runtime } from '../dist/runtime/session.js';
import { WorkflowContext } from '../dist/runtime/context.js';
import { ExecutorRegistry } from '../dist/runtime/registry.js';

const cli = resolve('dist/cli.js');

function observed(snapshot) {
  const { history, ...rest } = snapshot;
  return rest;
}

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-output-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
}

function invoke(args, cwd, timeout = 20000) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd, timeout });
}

async function logs(dir) {
  const names = (await readdir(join(dir, '.workflow'))).filter((name) => name.endsWith('.log'));
  const events = [];
  for (const name of names) {
    const text = await readFile(join(dir, '.workflow', name), 'utf8');
    for (const line of text.trim().split('\n')) if (line) events.push(JSON.parse(line));
  }
  return events;
}

test('root and nested output become container returns', async () => {
  const { dir, file } = await writeWorkflow('returns.xml', `<workflow env="typescript">
    <input name="price">100</input>
    <scope name="calculate">
      <input name="rate">0.05</input>
      <step name="tax" executor="code"><![CDATA[export default (wf) => wf.input("price") * wf.input("rate")]]></step>
      <output>wf.getReturn("tax")</output>
    </scope>
    <output>wf.getReturn("/calculate")</output>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.equal(workflow.root.output.expression, 'wf.getReturn("/calculate")');
  assert.equal(workflow.root.nodes.some((node) => node.type === 'output'), false);
  assert.equal(collectContainerOutput(findContainer(workflow, '/calculate')).expression, 'wf.getReturn("tax")');
  const collected = collectBuildUnits(workflow);
  assert.equal(collected.expressions.some((item) => item.role === 'output' && item.expression === 'wf.getReturn("tax")'), true);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '5\n');
});

test('multi-level output, parent reads child returns, and history is preserved', async () => {
  const { dir, file } = await writeWorkflow('nested.xml', `<workflow>
    <scope name="outer">
      <step name="gate" executor="code">export default () => 0</step>
      <scope name="inner">
        <step name="n" executor="code"><![CDATA[export default (wf) => (wf.getReturns("/outer/inner").length) + 1]]></step>
        <output>wf.getReturn("/outer/inner/n")</output>
      </scope>
      <step name="read" executor="code"><![CDATA[export default (wf) => wf.getReturn("/outer/inner")]]></step>
      <goto target="/outer/gate"><![CDATA[(wf.getReturns("/outer/inner") ?? []).length < 2]]></goto>
      <output>wf.getReturn("/outer/read") + wf.getReturn("/outer/inner")</output>
    </scope>
    <step name="done" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/outer"), wf.getReturns("/outer/inner").join("-"), wf.getReturn("/outer/inner/n")].join(",")]]></step>
    <output>wf.getReturn("/done")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '4,1-2,2\n');
});

test('root and nested inputs run before other nodes and output can read them', async () => {
  const { dir, file } = await writeWorkflow('inputs.xml', `<workflow>
    <input name="price">100</input>
    <scope name="calculate">
      <step name="tax" executor="code"><![CDATA[export default (wf) => [wf.input("price"), wf.input("rate"), wf.getState("seen") ?? "missing"].join(":")]]></step>
      <input name="rate">0.05</input>
      <output><![CDATA[wf.input("price") * wf.input("rate")]]></output>
    </scope>
    <output>wf.getReturn("/calculate")</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '5\n');
});

test('input failure stops later steps and skips output', async () => {
  const { dir, file } = await writeWorkflow('input-fail.xml', `<workflow>
    <scope name="box">
      <input name="bad">missing.value</input>
      <step name="after" executor="code">export default () => { throw new Error("after") }</step>
      <output>1</output>
    </scope>
    <output>2</output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.notEqual(run.status, 0);
  const events = await logs(dir);
  assert.equal(events.some((event) => event.type === 'cell-start' && event.payload.cell === 'after'), false);
  assert.equal(events.some((event) => event.type === 'container-output-start'), false);
});

test('output can read input, state, and step return, including falsey values', async () => {
  const { dir, file } = await writeWorkflow('values.xml', `<workflow>
    <input name="flag">false</input>
    <scope name="box">
      <step name="set" executor="code"><![CDATA[export default (wf) => { wf.setState("n", 0); return ""; }]]></step>
      <output><![CDATA[[wf.input("flag"), wf.getState("n"), wf.getReturn("set"), null]]]></output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  assert.deepEqual(await executeBuiltProgram(product), [false, 0, '', null]);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [false, 0, '', null]);
});

test('comment markers, CDATA, step schema output, and successful retry stay compatible', async () => {
  const { dir, file } = await writeWorkflow('compat-output.xml', `<workflow>
    <step name="n" executor="code" retry="1" output='{"type":"number"}'><![CDATA[export default () => {
      const fs = process.getBuiltinModule("fs");
      const n = Number(fs.existsSync("tries") ? fs.readFileSync("tries", "utf8") : "0") + 1;
      fs.writeFileSync("tries", String(n));
      if (n < 2) throw new Error("again");
      return n;
    }]]></step>
    <output><comment-start id="out"/><![CDATA[wf.getReturn("n")]]><comment-end id="out">not expression</comment-end></output>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '2\n');
});

test('workflows without output keep the last step return and nested containers add none', async () => {
  const { dir, file } = await writeWorkflow('compat.xml', `<workflow>
    <scope name="box">
      <step name="inside" executor="code">export default () => 9</step>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => [wf.getReturn("/box/inside"), wf.getReturn("/box") ?? "none"].join(",")]]></step>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '9,none\n');
});

test('undefined and failed output expressions fail the container', async () => {
  const undef = await writeWorkflow('undef.xml', `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <output>undefined</output>
  </workflow>`);
  const undefRun = invoke(['exec', undef.file], undef.dir);
  assert.notEqual(undefRun.status, 0);
  assert.match(undefRun.stderr, /undefined/);

  const boom = await writeWorkflow('boom.xml', `<workflow>
    <scope name="box">
      <step name="n" executor="code">export default () => 1</step>
      <output>missing.value</output>
    </scope>
  </workflow>`);
  const boomRun = invoke(['exec', boom.file], boom.dir);
  assert.notEqual(boomRun.status, 0);
  const events = await logs(boom.dir);
  const failed = events.find((event) => event.type === 'container-output-end' && event.payload.definitionPath === '/box');
  assert.equal(failed.payload.status, 'failed');
  assert.equal(events.some((event) => event.type === 'container-return' && event.payload.definitionPath === '/box'), false);
});

test('duplicate, blank, and conflicting output declarations are rejected', async () => {
  const duplicate = await writeWorkflow('dup.xml', `<workflow>
    <output>1</output>
    <output>2</output>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(duplicate.file), /already has an <output>|XML\/XSD/);

  const blank = await writeWorkflow('blank.xml', `<workflow><output>   </output></workflow>`);
  await assert.rejects(() => validateWorkflow(blank.file), /requires a expression|requires an expression/);

  const conflict = await writeWorkflow('conflict.xml', `<workflow>
    <step name="box" executor="code">export default () => 1</step>
    <scope name="box">
      <step name="inside" executor="code">export default () => 2</step>
      <output>2</output>
    </scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(conflict.file), /conflicts with a step return/);

  const allowed = await writeWorkflow('allowed.xml', `<workflow>
    <step name="box" executor="code">export default () => 1</step>
    <scope name="box">
      <step name="inside" executor="code">export default () => 2</step>
    </scope>
  </workflow>`);
  await validateWorkflow(allowed.file);
});

test('exit scope evaluates output and exit all or a false condition does not skip incorrectly', async () => {
  const scoped = await writeWorkflow('exit-scope.xml', `<workflow>
    <scope name="box">
      <step name="keep" executor="code">export default () => 3</step>
      <exit>true</exit>
      <step name="skip" executor="code">export default () => { throw new Error("skip") }</step>
      <output>wf.getReturn("keep") + 1</output>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => wf.getReturn("/box")]]></step>
  </workflow>`);
  const scopedRun = invoke(['exec', scoped.file], scoped.dir);
  assert.equal(scopedRun.status, 0, scopedRun.stderr);
  assert.equal(scopedRun.stdout, '4\n');

  const all = await writeWorkflow('exit-all.xml', `<workflow>
    <scope name="box">
      <step name="keep" executor="code">export default () => "kept"</step>
      <exit stop="all">true</exit>
      <output>"nope"</output>
    </scope>
    <output>"root"</output>
  </workflow>`);
  const allRun = invoke(['exec', all.file], all.dir);
  assert.equal(allRun.status, 0, allRun.stderr);
  assert.equal(allRun.stdout, 'kept\n');
  const allEvents = await logs(all.dir);
  assert.equal(allEvents.some((event) => event.type === 'container-output-start'), false);

  const cont = await writeWorkflow('exit-false.xml', `<workflow>
    <scope name="box">
      <exit>false</exit>
      <step name="keep" executor="code">export default () => 8</step>
      <output>wf.getReturn("keep")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const contRun = invoke(['exec', cont.file], cont.dir);
  assert.equal(contRun.status, 0, contRun.stderr);
  assert.equal(contRun.stdout, '8\n');
});

test('goto skips unvisited containers, does not rerun skipped inputs, and can reenter a container', async () => {
  const skip = await writeWorkflow('goto-skip.xml', `<workflow>
    <goto target="/after">true</goto>
    <scope name="box">
      <input name="label">"kept"</input>
      <step name="inside" executor="code">export default () => { throw new Error("inside") }</step>
      <output>"nope"</output>
    </scope>
    <step name="after" executor="code">export default () => "after"</step>
  </workflow>`);
  const skipRun = invoke(['exec', skip.file], skip.dir);
  assert.equal(skipRun.status, 0, skipRun.stderr);
  assert.equal(skipRun.stdout, 'after\n');
  const skipEvents = await logs(skip.dir);
  assert.equal(skipEvents.some((event) => event.type === 'container-output-start'), false);

  const jump = await writeWorkflow('goto-input.xml', `<workflow>
    <goto target="/box/inside">true</goto>
    <scope name="box">
      <input name="label">"kept"</input>
      <step name="inside" executor="code"><![CDATA[export default (wf) => wf.input("label") ?? "missing"]]></step>
      <output>wf.getReturn("inside")</output>
    </scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(jump.file), /not a direct step/);

  const entered = await writeWorkflow('goto-enter.xml', `<workflow>
    <scope name="box">
      <input name="label">"kept"</input>
      <step name="inside" executor="code"><![CDATA[export default (wf) => wf.input("label") ?? "missing"]]></step>
      <output>wf.getReturn("inside")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const enteredRun = invoke(['exec', entered.file], entered.dir);
  assert.equal(enteredRun.status, 0, enteredRun.stderr);
  assert.equal(enteredRun.stdout, 'kept\n');

  const again = await writeWorkflow('goto-reenter.xml', `<workflow>
    <step name="again" executor="code">export default () => 0</step>
    <scope name="box">
      <step name="inside" executor="code"><![CDATA[export default (wf) => (wf.getReturns("/box") ?? []).length + 1]]></step>
      <output>wf.getReturn("inside")</output>
    </scope>
    <goto target="/again"><![CDATA[(wf.getReturns("/box") ?? []).length < 2]]></goto>
    <step name="done" executor="code"><![CDATA[export default (wf) => wf.getReturns("/box").join(",")]]></step>
  </workflow>`);
  const againRun = invoke(['exec', again.file], again.dir);
  assert.equal(againRun.status, 0, againRun.stderr);
  assert.equal(againRun.stdout, '1,2\n');
});

test('step failure, timeout, and cancellation skip output', async () => {
  const fail = await writeWorkflow('step-fail.xml', `<workflow>
    <scope name="box">
      <step name="bad" executor="code">export default () => { throw new Error("bad") }</step>
      <output>1</output>
    </scope>
  </workflow>`);
  const failRun = invoke(['exec', fail.file], fail.dir);
  assert.notEqual(failRun.status, 0);
  assert.equal((await logs(fail.dir)).some((event) => event.type === 'container-output-start'), false);

  const timeout = await writeWorkflow('timeout.xml', `<workflow>
    <scope name="box">
      <step name="hang" executor="code" timeout="50"><![CDATA[export default () => new Promise(() => {})]]></step>
      <output>1</output>
    </scope>
  </workflow>`);
  const timeoutRun = invoke(['exec', timeout.file], timeout.dir);
  assert.notEqual(timeoutRun.status, 0);
  assert.equal((await logs(timeout.dir)).some((event) => event.type === 'container-output-start'), false);

  const cancel = await writeWorkflow('cancel.xml', `<workflow>
    <scope name="box">
      <step name="hang" executor="code"><![CDATA[export default () => new Promise(() => { setInterval(() => {}, 1000); })]]></step>
      <output>1</output>
    </scope>
  </workflow>`);
  const product = await buildWorkflowFile(cancel.file);
  const seen = [];
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      handle.subscribe((event) => {
        seen.push(event);
        if (event.type === 'cell-start' && event.payload.cell === 'hang') handle.abort();
      });
    },
  }), /cancel/i);
  assert.equal(seen.some((event) => event.type === 'container-output-start'), false);
});

test('cancellation after output evaluation and cleanup failure do not commit the return', async () => {
  const { dir, file } = await writeWorkflow('pending.xml', `<workflow>
    <scope name="box">
      <step name="n" executor="code">export default () => 1</step>
      <output>wf.getReturn("n")</output>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => wf.getReturn("/box") ?? "missing"]]></step>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const events = [];
  await assert.rejects(() => executeBuiltProgram(product, [], {
    onReady(handle) {
      handle.subscribe((event) => {
        events.push(event);
        if (event.type === 'container-output-end' && event.payload.definitionPath === '/box' && event.payload.status === 'succeeded') {
          handle.abort();
        }
      });
    },
  }), /cancel/i);
  assert.equal(events.some((event) => event.type === 'container-output-end' && event.payload.definitionPath === '/box'), true);
  assert.equal(events.some((event) => event.type === 'container-return' && event.payload.definitionPath === '/box'), false);

  const wf = new WorkflowContext([]);
  const publisher = new EventPublisher('cleanup-output');
  const runtime = new Runtime(wf, publisher, new ExecutorRegistry(), {
    evaluate: async () => 7,
  });
  await runtime.openRoot();
  await runtime.startInstance();
  await runtime.enterContainer('/box');
  await runtime.startInstance();
  runtime.lifecycle.current.own({
    name: 'box-temp',
    close: async () => { throw new Error('box cleanup failed'); },
  });
  await assert.rejects(() => runtime.completeContainer('/box', { expression: '7', scopes: ['box'] }), /cleanup failed|box cleanup failed/);
  assert.equal(wf.getReturn('/box'), undefined);
  await runtime.failContainers(new Error('box cleanup failed'));
  await publisher.close();
});

test('the same instance evaluates output once and a later parent step can read the committed return', async () => {
  const wf = new WorkflowContext([]);
  const publisher = new EventPublisher('once');
  let evaluations = 0;
  const runtime = new Runtime(wf, publisher, new ExecutorRegistry(), {
    evaluate: async () => {
      evaluations += 1;
      return 4;
    },
  });
  await runtime.openRoot();
  await runtime.startInstance();
  await runtime.enterContainer('/box');
  await runtime.startInstance();
  await runtime.completeContainer('/box', { expression: '4', scopes: ['box'] });
  assert.equal(evaluations, 1);
  assert.equal(wf.getReturn('/box'), 4);
  await assert.rejects(() => runtime.completeContainer('/box', { expression: '4', scopes: ['box'] }), /Cannot complete|current container/);
  assert.equal(evaluations, 1);
  await runtime.finishContainers('succeeded');
  await publisher.close();

  const { dir, file } = await writeWorkflow('parent-read.xml', `<workflow>
    <scope name="box">
      <step name="n" executor="code">export default () => 6</step>
      <output>wf.getReturn("n")</output>
    </scope>
    <step name="after" executor="code"><![CDATA[export default (wf) => wf.getReturn("/box")]]></step>
  </workflow>`);
  const run = invoke(['exec', file], dir);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '6\n');
});

test('output expression changes invalidate program cache and keep the environment', async () => {
  const { dir, file } = await writeWorkflow('cache.xml', `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <output>1</output>
  </workflow>`);
  const first = await buildWorkflowFile(file);
  const second = await buildWorkflowFile(file);
  assert.equal(first.programIdentity, second.programIdentity);
  assert.equal(first.environmentIdentity, second.environmentIdentity);
  await writeFile(file, `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <output>2</output>
  </workflow>`);
  const third = await buildWorkflowFile(file);
  assert.notEqual(third.programIdentity, first.programIdentity);
  assert.equal(third.environmentIdentity, first.environmentIdentity);
  const collected = collectBuildUnits(await loadWorkflow(file));
  assert.equal(collected.expressions.some((item) => item.role === 'output' && item.expression === '2'), true);
});

test('generated programs, CLI, application API, live events, and replay stay aligned', async () => {
  const { dir, file } = await writeWorkflow('align.xml', `<workflow>
    <scope name="box">
      <step name="n" executor="code">export default () => 11</step>
      <output>wf.getReturn("n")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const seen = [];
  let logPath;
  const api = await executeBuiltProgram(product, [], {
    onReady(handle) { logPath = handle.logPath; },
    subscribe(event) { seen.push(event); },
  });
  const cliRun = invoke(['exec', file], dir);
  const composed = await runWorkflow(file);
  assert.equal(api, 11);
  assert.equal(composed, 11);
  assert.equal(cliRun.status, 0, cliRun.stderr);
  assert.equal(cliRun.stdout, '11\n');
  const direct = spawnSync(process.execPath, [product.programPath], { encoding: 'utf8', cwd: dir, timeout: 20000 });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, '11\n');
  const replayed = await replayRunEvents(logPath);
  const live = seen.length ? seen : [];
  assert.equal(live.some((event) => event.type === 'container-output-start' && event.payload.definitionPath === '/box'), true);
  assert.equal(live.some((event) => event.type === 'container-return' && event.payload.definitionPath === '/box'), true);
  assert.equal(live.some((event) => event.type === 'cell-start' && event.payload.kind === 'output'), false);
  const liveBox = live.find((event) => event.type === 'container-return' && event.payload.definitionPath === '/');
  assert.equal(replayed.containers.some((item) => item.definitionPath === '/box' && item.instances.some((instance) => instance.output?.status === 'committed')), true);
  assert.equal(Boolean(liveBox), true);
});

function assertFailedRun(seen, live, path) {
  const outputEnd = seen.find((event) => event.type === 'container-output-end' && event.payload.definitionPath === path);
  assert.equal(outputEnd.payload.status, 'failed');
  assert.equal(seen.some((event) => event.type === 'container-return' && event.payload.definitionPath === path), false);
  assert.equal(seen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === path).payload.outcome, 'failed');
  assert.equal(seen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'failed');
  assert.equal(seen.find((event) => event.type === 'run-error').payload.status, 'failed');
  assert.equal(seen.some((event) => event.type === 'run-cancelled' || event.type === 'run-end'), false);
  const snapshot = live.getRunSnapshot();
  assert.equal(snapshot.status, 'failed');
  assert.equal(snapshot.containers.find((container) => container.definitionPath === path).status, 'failed');
  return snapshot;
}

test('output failure keeps failed classification when a subscriber then cancels', async () => {
  const root = await writeWorkflow('root-fail-abort.xml', `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <output>missing.value</output>
  </workflow>`);
  const rootProduct = await buildWorkflowFile(root.file);
  const rootSeen = [];
  let rootLive;
  await assert.rejects(() => executeBuiltProgram(rootProduct, [], {
    onReady(handle) {
      rootLive = handle;
      handle.subscribe((event) => {
        rootSeen.push(event);
        if (event.type === 'container-output-end' && event.payload.status === 'failed') handle.abort();
      });
    },
  }), (error) => {
    assert.equal(error instanceof ApplicationError, true);
    assert.equal(error.kind, 'execution');
    return true;
  });
  const rootSnapshot = assertFailedRun(rootSeen, rootLive, '/');
  assert.deepEqual(observed(await replayRunEvents(rootLive.logPath)), observed(rootSnapshot));

  const nested = await writeWorkflow('nested-fail-abort.xml', `<workflow>
    <scope name="box">
      <step name="n" executor="code">export default () => 1</step>
      <output>missing.value</output>
    </scope>
    <step name="after" executor="code">export default () => { throw new Error("after") }</step>
  </workflow>`);
  const nestedProduct = await buildWorkflowFile(nested.file);
  const nestedSeen = [];
  let nestedLive;
  await assert.rejects(() => executeBuiltProgram(nestedProduct, [], {
    onReady(handle) {
      nestedLive = handle;
      handle.subscribe((event) => {
        nestedSeen.push(event);
        if (event.type === 'container-output-end' && event.payload.definitionPath === '/box' && event.payload.status === 'failed') {
          handle.abort();
        }
      });
    },
  }), (error) => {
    assert.equal(error instanceof ApplicationError, true);
    assert.equal(error.kind, 'execution');
    return true;
  });
  assert.equal(nestedSeen.some((event) => event.type === 'cell-start' && event.payload.cell === 'after'), false);
  const nestedSnapshot = assertFailedRun(nestedSeen, nestedLive, '/box');
  assert.deepEqual(observed(await replayRunEvents(nestedLive.logPath)), observed(nestedSnapshot));
});

test('cancellation before, during, and after output evaluation stays cancelled and does not commit', async () => {
  const before = await writeWorkflow('output-before-cancel.xml', `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <output>wf.getReturn("/n")</output>
  </workflow>`);
  const beforeProduct = await buildWorkflowFile(before.file);
  const beforeSeen = [];
  let beforeLive;
  await assert.rejects(() => executeBuiltProgram(beforeProduct, [], {
    onReady(handle) {
      beforeLive = handle;
      handle.subscribe((event) => {
        beforeSeen.push(event);
        if (event.type === 'cell-end' && event.payload.cell === 'n') handle.abort();
      });
    },
  }), /cancel/i);
  assert.equal(beforeSeen.some((event) => event.type === 'container-output-start'), false);
  assert.equal(beforeSeen.some((event) => event.type === 'container-return'), false);
  assert.equal(beforeSeen.find((event) => event.type === 'run-cancelled').payload.status, 'cancelled');
  assert.equal(beforeLive.getRunSnapshot().status, 'cancelled');
  assert.deepEqual(observed(await replayRunEvents(beforeLive.logPath)), observed(beforeLive.getRunSnapshot()));

  const during = await writeWorkflow('output-during-cancel.xml', `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <output><![CDATA[new Promise(() => { setInterval(() => {}, 1000); })]]></output>
  </workflow>`);
  const duringProduct = await buildWorkflowFile(during.file);
  const duringSeen = [];
  let duringLive;
  await assert.rejects(() => executeBuiltProgram(duringProduct, [], {
    onReady(handle) {
      duringLive = handle;
      handle.subscribe((event) => {
        duringSeen.push(event);
        if (event.type === 'container-output-start' && event.payload.definitionPath === '/') handle.abort();
      });
    },
  }), /cancel/i);
  assert.equal(duringSeen.find((event) => event.type === 'container-output-end' && event.payload.definitionPath === '/').payload.status, 'cancelled');
  assert.equal(duringSeen.some((event) => event.type === 'container-return'), false);
  assert.equal(duringSeen.find((event) => event.type === 'container-execution-end' && event.payload.definitionPath === '/').payload.outcome, 'cancelled');
  assert.equal(duringSeen.find((event) => event.type === 'run-cancelled').payload.status, 'cancelled');
  assert.equal(duringLive.getRunSnapshot().status, 'cancelled');
  assert.deepEqual(observed(await replayRunEvents(duringLive.logPath)), observed(duringLive.getRunSnapshot()));

  const after = await writeWorkflow('output-after-cancel.xml', `<workflow>
    <step name="n" executor="code">export default () => 1</step>
    <output>wf.getReturn("/n")</output>
  </workflow>`);
  const afterProduct = await buildWorkflowFile(after.file);
  const afterSeen = [];
  let afterLive;
  await assert.rejects(() => executeBuiltProgram(afterProduct, [], {
    onReady(handle) {
      afterLive = handle;
      handle.subscribe((event) => {
        afterSeen.push(event);
        if (event.type === 'container-output-end' && event.payload.definitionPath === '/' && event.payload.status === 'succeeded') {
          handle.abort();
        }
      });
    },
  }), /cancel/i);
  assert.equal(afterSeen.some((event) => event.type === 'container-output-end' && event.payload.status === 'succeeded'), true);
  assert.equal(afterSeen.some((event) => event.type === 'container-return'), false);
  assert.equal(afterSeen.find((event) => event.type === 'run-cancelled').payload.status, 'cancelled');
  assert.equal(afterLive.getRunSnapshot().status, 'cancelled');
  assert.deepEqual(observed(await replayRunEvents(afterLive.logPath)), observed(afterLive.getRunSnapshot()));
});
