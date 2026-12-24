import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildWorkflowFile, executeBuiltProgram, runWorkflow, validateWorkflow } from '../dist/app.js';
import { loadWorkflow } from '../dist/xml/workflow.js';
import { programIdentity } from '../dist/generator/cache.js';

const cli = resolve('dist/cli.js');

async function writeWorkflow(name, xml) {
  const dir = await mkdtemp(join(tmpdir(), 'orcell-par-'));
  const file = join(dir, name);
  await writeFile(file, xml);
  return { dir, file };
}

function invoke(args, cwd, timeout = 20000, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    cwd,
    timeout,
    env: { ...process.env, ...env },
  });
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test('sequential workflows stay compatible and default mode is sequential', async () => {
  const { dir, file } = await writeWorkflow('seq.xml', `<workflow>
    <step name="a" executor="code">export default () => 1</step>
    <step name="b" executor="code">export default (wf) => wf.getReturn("a") + 1</step>
  </workflow>`);
  const workflow = await loadWorkflow(file);
  assert.equal(workflow.root.mode, 'sequential');
  assert.equal(workflow.root.join, undefined);
  assert.equal(await runWorkflow(file), 2);
  const ran = invoke(['exec', file], dir);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, '2\n');
});

test('parser accepts parallel join defaults and rejects join without parallel', async () => {
  const ok = await writeWorkflow('ok.xml', `<workflow>
    <scope name="tasks" mode="parallel">
      <step name="a" executor="code">export default () => 1</step>
    </scope>
  </workflow>`);
  const workflow = await loadWorkflow(ok.file);
  const scope = workflow.root.nodes[0];
  assert.equal(scope.mode, 'parallel');
  assert.equal(scope.join, 'all');
  const bad = await writeWorkflow('bad.xml', `<workflow join="all">
    <step name="a" executor="code">export default () => 1</step>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(bad.file), /join requires mode="parallel"/);
  const race = await writeWorkflow('race.xml', `<workflow mode="sequential" join="race">
    <step name="a" executor="code">export default () => 1</step>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(race.file), /join requires mode="parallel"/);
});

test('parallel join all runs two steps and evaluates output once', async () => {
  const { dir, file } = await writeWorkflow('all.xml', '<workflow></workflow>');
  const counter = join(dir, 'outputs');
  await writeFile(file, `<workflow>
    <scope name="tasks" mode="parallel" join="all">
      <step name="a" executor="code">export default () => 1</step>
      <step name="b" executor="code">export default () => 2</step>
      <output><![CDATA[(() => { const fs = process.getBuiltinModule("fs"); const p = ${JSON.stringify(counter)}; const n = Number(fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "0") + 1; fs.writeFileSync(p, String(n)); return [wf.getReturn("a"), wf.getReturn("b"), n]; })()]]></output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  const result = await runWorkflow(file, [], { maxWorkers: 2 });
  assert.deepEqual(result, [1, 2, 1]);
});

test('parallel branches overlap using a file barrier', async () => {
  const { dir, file } = await writeWorkflow('overlap.xml', '<workflow></workflow>');
  const startA = join(dir, 'start-a');
  const startB = join(dir, 'start-b');
  await writeFile(file, `<workflow>
    <scope name="tasks" mode="parallel">
      <step name="a" executor="code"><![CDATA[export default async () => {
        const fs = process.getBuiltinModule("fs");
        fs.writeFileSync(${JSON.stringify(startA)}, "1");
        const start = Date.now();
        while (!fs.existsSync(${JSON.stringify(startB)})) {
          if (Date.now() - start > 4000) throw new Error("a did not overlap");
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        return "a";
      }]]></step>
      <step name="b" executor="code"><![CDATA[export default async () => {
        const fs = process.getBuiltinModule("fs");
        fs.writeFileSync(${JSON.stringify(startB)}, "1");
        const start = Date.now();
        while (!fs.existsSync(${JSON.stringify(startA)})) {
          if (Date.now() - start > 4000) throw new Error("b did not overlap");
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        return "b";
      }]]></step>
      <output>[wf.getReturn("a"), wf.getReturn("b")]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  const product = await buildWorkflowFile(file);
  const result = await executeBuiltProgram(product, [], { maxWorkers: 2 });
  assert.deepEqual(result, ['a', 'b']);
  const direct = spawnSync(process.execPath, [product.programPath], {
    encoding: 'utf8',
    cwd: dir,
    timeout: 20000,
    env: { ...process.env, ORCELL_MAX_WORKERS: '2' },
  });
  assert.equal(direct.status, 0, direct.stderr);
});

test('nested sequential and nested parallel scopes keep inner order', async () => {
  const { file } = await writeWorkflow('nested.xml', `<workflow>
    <scope name="outer" mode="parallel">
      <scope name="left">
        <step name="l1" executor="code">export default () => 1</step>
        <step name="l2" executor="code">export default (wf) => wf.getReturn("l1") + 1</step>
        <output>wf.getReturn("l2")</output>
      </scope>
      <scope name="right" mode="parallel">
        <step name="r1" executor="code">export default () => 3</step>
        <step name="r2" executor="code">export default () => 4</step>
        <output>wf.getReturn("r1") + wf.getReturn("r2")</output>
      </scope>
      <output>[wf.getReturn("left"), wf.getReturn("right")]</output>
    </scope>
    <output>wf.getReturn("/outer")</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(file, [], { maxWorkers: 2 }), [2, 7]);
});

test('join race keeps the first successful branch and hides loser returns', async () => {
  const { file } = await writeWorkflow('race.xml', `<workflow>
    <scope name="tasks" mode="parallel" join="race">
      <step name="fail" executor="code">export default () => { throw new Error("nope") }</step>
      <step name="slow" executor="code"><![CDATA[export default async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return "slow";
      }]]></step>
      <step name="fast" executor="code">export default () => "fast"</step>
      <output>[wf.getReturn("fast") ?? null, wf.getReturn("slow") ?? null, wf.getReturn("fail") ?? null]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(file, [], { maxWorkers: 2 }), ['fast', null, null]);
});

test('join race fails only after every branch fails', async () => {
  const { file } = await writeWorkflow('race-fail.xml', `<workflow>
    <scope name="tasks" mode="parallel" join="race">
      <step name="a" executor="code">export default () => { throw new Error("a-fail") }</step>
      <step name="b" executor="code">export default () => { throw new Error("b-fail") }</step>
    </scope>
  </workflow>`);
  await assert.rejects(() => runWorkflow(file, [], { maxWorkers: 2 }), /All parallel branches failed: \/tasks\/a: .*a-fail.*; \/tasks\/b: .*b-fail/);
});

test('join all fail-fast keeps the original failure and skips output', async () => {
  const { dir, file } = await writeWorkflow('fail.xml', '<workflow></workflow>');
  const marker = join(dir, 'output-ran');
  await writeFile(file, `<workflow>
    <scope name="tasks" mode="parallel" join="all">
      <step name="bad" executor="code">export default () => { throw new Error("original") }</step>
      <step name="wait" executor="code"><![CDATA[export default async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return 1;
      }]]></step>
      <output><![CDATA[(() => { process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "1"); return 1; })()]]></output>
    </scope>
    <step name="after" executor="code">export default () => { throw new Error("after") }</step>
  </workflow>`);
  await assert.rejects(() => runWorkflow(file, [], { maxWorkers: 2 }), /original/);
  assert.equal(await exists(marker), false);
});

test('distinct state writes merge and conflicting writes do not partially commit', async () => {
  const ok = await writeWorkflow('merge.xml', `<workflow>
    <scope name="tasks" mode="parallel">
      <step name="a" executor="code">export default (wf) => { wf.setState("x", 1); return 1; }</step>
      <step name="b" executor="code">export default (wf) => { wf.setState("y", 2); return 2; }</step>
      <output>[wf.getState("x"), wf.getState("y")]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(ok.file, [], { maxWorkers: 2 }), [1, 2]);

  const conflict = await writeWorkflow('conflict.xml', `<workflow>
    <step name="seed" executor="code">export default (wf) => { wf.setState("keep", 7); return 7; }</step>
    <scope name="tasks" mode="parallel">
      <step name="a" executor="code">export default (wf) => { wf.setState("n", 1); return 1; }</step>
      <step name="b" executor="code">export default (wf) => { wf.setState("n", 1); return 1; }</step>
    </scope>
    <step name="after" executor="code">export default (wf) => wf.getState("n")</step>
  </workflow>`);
  await assert.rejects(() => runWorkflow(conflict.file, [], { maxWorkers: 2 }), /State conflict on 'tasks\/n'/);
});

test('branch local returns stay visible and sibling uncommitted writes stay hidden', async () => {
  const iso = await writeWorkflow('iso.xml', '<workflow></workflow>');
  const leftWrote = join(iso.dir, 'left-wrote');
  const rightRead = join(iso.dir, 'right-read');
  const file = iso.file;
  await writeFile(file, `<workflow>
    <step name="seed" executor="code">export default (wf) => { wf.setState("base", 1); return 1; }</step>
    <scope name="tasks" mode="parallel">
      <scope name="left">
        <step name="write" executor="code"><![CDATA[export default async (wf) => {
          wf.setState("local", 9);
          const fs = process.getBuiltinModule("fs");
          fs.writeFileSync(${JSON.stringify(leftWrote)}, "1");
          const start = Date.now();
          while (!fs.existsSync(${JSON.stringify(rightRead)})) {
            if (Date.now() - start > 4000) throw new Error("left wait");
            await new Promise((resolve) => setTimeout(resolve, 15));
          }
          return wf.getState("local");
        }]]></step>
        <step name="again" executor="code">export default (wf) => wf.getReturn("write")</step>
        <output>wf.getReturn("again")</output>
      </scope>
      <step name="right" executor="code"><![CDATA[export default async (wf) => {
        const fs = process.getBuiltinModule("fs");
        const start = Date.now();
        while (!fs.existsSync(${JSON.stringify(leftWrote)})) {
          if (Date.now() - start > 4000) throw new Error("right wait");
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        const seen = wf.getState("local") ?? wf.getState("base");
        fs.writeFileSync(${JSON.stringify(rightRead)}, String(seen));
        return seen;
      }]]></step>
      <output>[wf.getReturn("left"), wf.getReturn("right")]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(file, [], { maxWorkers: 2 }), [9, 1]);
});

test('isolated parallel parent and isolated nested branch keep private state', async () => {
  const parent = await writeWorkflow('iso-parent.xml', `<workflow>
    <step name="seed" executor="code">export default (wf) => { wf.setState("secret", 4); return 4; }</step>
    <scope name="box" mode="parallel" isolated="true">
      <step name="peek" executor="code">export default (wf) => wf.getState("secret") ?? "hidden"</step>
      <output>wf.getReturn("peek")</output>
    </scope>
    <output>wf.getReturn("/box")</output>
  </workflow>`);
  assert.equal(await runWorkflow(parent.file, [], { maxWorkers: 2 }), 'hidden');

  const nested = await writeWorkflow('iso-nested.xml', `<workflow>
    <scope name="tasks" mode="parallel">
      <scope name="priv" isolated="true">
        <step name="hide" executor="code">export default (wf) => { wf.setState("inner", 5); return wf.getState("inner"); }</step>
        <output>wf.getReturn("hide")</output>
      </scope>
      <step name="peer" executor="code">export default (wf) => wf.getState("inner") ?? "none"</step>
      <output>[wf.getReturn("priv"), wf.getReturn("peer")]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(nested.file, [], { maxWorkers: 2 }), [5, 'none']);
});

test('parallel input runs once before branches and output failure fails the container', async () => {
  const once = await writeWorkflow('input.xml', '<workflow></workflow>');
  const inputs = join(once.dir, 'inputs');
  await writeFile(once.file, `<workflow>
    <scope name="tasks" mode="parallel">
      <input name="n"><![CDATA[(() => { const fs = process.getBuiltinModule("fs"); const p = ${JSON.stringify(inputs)}; const n = Number(fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "0") + 1; fs.writeFileSync(p, String(n)); return n; })()]]></input>
      <step name="a" executor="code">export default (wf) => wf.input("n")</step>
      <step name="b" executor="code">export default (wf) => wf.input("n")</step>
      <output>[wf.getReturn("a"), wf.getReturn("b")]</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(once.file, [], { maxWorkers: 2 }), [1, 1]);

  const fail = await writeWorkflow('out-fail.xml', `<workflow>
    <scope name="tasks" mode="parallel">
      <step name="a" executor="code">export default () => 1</step>
      <step name="b" executor="code">export default () => 2</step>
      <output>undefined</output>
    </scope>
  </workflow>`);
  await assert.rejects(() => runWorkflow(fail.file, [], { maxWorkers: 2 }), /undefined/);
});

test('parallel timeout covers branches and lifetime drains a running instance', async () => {
  const timed = await writeWorkflow('timeout.xml', `<workflow>
    <scope name="tasks" mode="parallel" timeout="150">
      <step name="a" executor="code"><![CDATA[export default async () => { await new Promise((r) => setTimeout(r, 2000)); return 1; }]]></step>
      <step name="b" executor="code"><![CDATA[export default async () => { await new Promise((r) => setTimeout(r, 2000)); return 2; }]]></step>
    </scope>
  </workflow>`);
  await assert.rejects(() => runWorkflow(timed.file, [], { maxWorkers: 2 }), /timed out|Timeout/i);

  const life = await writeWorkflow('life.xml', `<workflow>
    <scope name="tasks" mode="parallel" lifetime="80" runs="1">
      <step name="a" executor="code"><![CDATA[export default async () => { await new Promise((r) => setTimeout(r, 200)); return 1; }]]></step>
      <step name="b" executor="code"><![CDATA[export default async () => { await new Promise((r) => setTimeout(r, 200)); return 2; }]]></step>
      <output>wf.getReturn("a") + wf.getReturn("b")</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  assert.equal(await runWorkflow(life.file, [], { maxWorkers: 2 }), 3);
});

test('goto and exit rules honor the parallel boundary', async () => {
  const legal = await writeWorkflow('goto-ok.xml', `<workflow>
    <scope name="p" mode="parallel">
      <scope name="ba">
        <step name="a" executor="code"><![CDATA[export default (wf) => { const n = (wf.getState("n") ?? 0) + 1; wf.setState("n", n); return n; }]]></step>
        <goto target="a"><![CDATA[wf.getReturn("a") < 3]]></goto>
        <output>wf.getReturn("a")</output>
      </scope>
      <step name="c" executor="code">export default () => 9</step>
      <output>[wf.getReturn("ba"), wf.getReturn("c")]</output>
    </scope>
    <output>wf.getReturn("/p")</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(legal.file, [], { maxWorkers: 2 }), [3, 9]);

  const cross = await writeWorkflow('goto-cross.xml', `<workflow>
    <scope name="p" mode="parallel">
      <scope name="ba">
        <step name="a" executor="code">export default () => 1</step>
        <goto target="/p/bb/b">false</goto>
      </scope>
      <scope name="bb">
        <step name="b" executor="code">export default () => 2</step>
      </scope>
    </scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(cross.file), /not a direct step|parallel/);

  const ancestor = await writeWorkflow('goto-anc.xml', `<workflow>
    <step name="root" executor="code">export default () => 1</step>
    <scope name="p" mode="parallel">
      <scope name="ba">
        <step name="a" executor="code">export default () => 2</step>
        <goto target="/root">false</goto>
      </scope>
      <step name="c" executor="code">export default () => 3</step>
    </scope>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(ancestor.file), /parallel container boundary/);

  const direct = await writeWorkflow('direct.xml', `<workflow mode="parallel">
    <step name="a" executor="code">export default () => 1</step>
    <exit>false</exit>
  </workflow>`);
  await assert.rejects(() => validateWorkflow(direct.file), /direct <exit>/);

  const exitScope = await writeWorkflow('exit-scope.xml', `<workflow>
    <scope name="p" mode="parallel">
      <scope name="ba">
        <step name="keep" executor="code">export default () => "kept"</step>
        <exit>true</exit>
        <step name="skip" executor="code">export default () => { throw new Error("skip") }</step>
        <output>wf.getReturn("keep")</output>
      </scope>
      <step name="c" executor="code">export default () => "c"</step>
      <output>[wf.getReturn("ba"), wf.getReturn("c")]</output>
    </scope>
    <output>wf.getReturn("/p")</output>
  </workflow>`);
  assert.deepEqual(await runWorkflow(exitScope.file, [], { maxWorkers: 2 }), ['kept', 'c']);

  const exitAll = await writeWorkflow('exit-all.xml', '<workflow></workflow>');
  await writeFile(exitAll.file, `<workflow>
    <scope name="p" mode="parallel">
      <scope name="ba">
        <step name="keep" executor="code">export default () => "kept"</step>
        <exit stop="all">true</exit>
        <step name="skip" executor="code">export default () => { throw new Error("skip") }</step>
      </scope>
      <step name="slow" executor="code"><![CDATA[export default async () => { await new Promise((r) => setTimeout(r, 400)); return "slow"; }]]></step>
    </scope>
    <step name="later" executor="code"><![CDATA[export default () => { process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(join(exitAll.dir, "later"))}, "1"); return "later"; }]]></step>
  </workflow>`);
  await runWorkflow(exitAll.file, [], { maxWorkers: 2 });
  assert.equal(await exists(join(exitAll.dir, 'later')), false);
});

test('worker capacity smaller than branch count and nested maxWorkers=1 do not deadlock', async () => {
  const small = await writeWorkflow('cap.xml', `<workflow>
    <scope name="tasks" mode="parallel">
      <step name="a" executor="code">export default () => 1</step>
      <step name="b" executor="code">export default () => 2</step>
      <step name="c" executor="code">export default () => 3</step>
      <output>wf.getReturn("a") + wf.getReturn("b") + wf.getReturn("c")</output>
    </scope>
    <output>wf.getReturn("/tasks")</output>
  </workflow>`);
  assert.equal(await runWorkflow(small.file, [], { maxWorkers: 1 }), 6);

  const nested = await writeWorkflow('nest1.xml', `<workflow>
    <scope name="outer" mode="parallel">
      <scope name="left" mode="parallel">
        <step name="l1" executor="code">export default () => 1</step>
        <step name="l2" executor="code">export default () => 2</step>
        <output>wf.getReturn("l1") + wf.getReturn("l2")</output>
      </scope>
      <step name="right" executor="code">export default () => 3</step>
      <output>wf.getReturn("left") + wf.getReturn("right")</output>
    </scope>
    <output>wf.getReturn("/outer")</output>
  </workflow>`);
  assert.equal(await runWorkflow(nested.file, [], { maxWorkers: 1, maxBranches: 1 }), 6);
});

test('worker crash during parallel execution fails the join', async () => {
  const { file } = await writeWorkflow('crash.xml', `<workflow>
    <scope name="tasks" mode="parallel">
      <step name="boom" executor="code">export default () => { process.kill(process.pid, "SIGKILL"); }</step>
      <step name="ok" executor="code"><![CDATA[export default async () => { await new Promise((r) => setTimeout(r, 200)); return 1; }]]></step>
    </scope>
  </workflow>`);
  await assert.rejects(() => runWorkflow(file, [], { maxWorkers: 2 }));
});

test('program identity includes mode and join while environment cache stays reusable', async () => {
  const { dir, file } = await writeWorkflow('id.xml', `<workflow>
    <scope name="tasks">
      <step name="a" executor="code">export default () => 1</step>
      <step name="b" executor="code">export default () => 2</step>
    </scope>
  </workflow>`);
  const first = invoke(['build', file], dir);
  assert.equal(first.status, 0, first.stderr);
  const firstProgram = first.stdout.trim();
  const envRoot = join(dir, '.workflow', 'environments');
  const envName = (await readdir(envRoot))[0];
  await writeFile(file, `<workflow>
    <scope name="tasks" mode="parallel" join="race">
      <step name="a" executor="code">export default () => 1</step>
      <step name="b" executor="code">export default () => 2</step>
    </scope>
  </workflow>`);
  const second = invoke(['build', file], dir);
  assert.equal(second.status, 0, second.stderr);
  assert.notEqual(second.stdout.trim(), firstProgram);
  assert.deepEqual(await readdir(envRoot), [envName]);
  const workflow = await loadWorkflow(file);
  assert.equal(workflow.root.nodes[0].mode, 'parallel');
  assert.equal(workflow.root.nodes[0].join, 'race');
  assert.equal(typeof programIdentity, 'function');
});
