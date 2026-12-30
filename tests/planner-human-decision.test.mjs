import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "./fixtures/run-files.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { CancellationError, buildWorkflow, runWorkflow } from "orcell";

const stepPath = join(process.cwd(), "development/steps/plan-phase.mjs");
const askHumanPath = join(process.cwd(), "development/steps/ask-human.mjs");
const cursorAdapterPath = join(process.cwd(), "development/steps/cursor.mjs");
const codexAdapterPath = join(process.cwd(), "development/steps/codex.mjs");
const cursorFixture = join(process.cwd(), "tests/fixtures/cursor-agent.mjs");
const codexFixture = join(process.cwd(), "tests/fixtures/codex-agent.mjs");
const cursorAdapter = await import(pathToFileURL(cursorAdapterPath).href);
const codexAdapter = await import(pathToFileURL(codexAdapterPath).href);
const askHuman = await import(pathToFileURL(askHumanPath).href);
const gitApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/git-workspace.mjs")).href
);
const stateApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/run-state.mjs")).href
);
const lockApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/workspace-lock.mjs")).href
);
const recoveryApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/recovery.mjs")).href
);

await chmod(cursorFixture, 0o755);
await chmod(codexFixture, 0o755);

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  }).trim();
}

function planMarkdown(notes = "Fixture planner flow.") {
  return `# Fixture

## Manifest

\`\`\`json
{
  "planId": "fixture-plan",
  "phases": [
    {
      "phaseId": "fixture.1",
      "goal": "Produce a fixture implementation prompt.",
      "scope": "Local fixtures only.",
      "constraints": "No paid calls.",
      "acceptance": ["The planner prompt is recorded."]
    }
  ]
}
\`\`\`

## Notes

${notes}
`;
}

async function withRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "orcell-planner-"));
  const remote = await mkdtemp(join(tmpdir(), "orcell-planner-remote-"));
  git(remote, ["init", "--bare", "-b", "main"]);
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.name", "Fixture"]);
  git(root, ["config", "user.email", "fixture@example.test"]);
  await writeFile(join(root, "readme.txt"), "base\n");
  await writeFile(join(root, ".gitignore"), ".workflow/\nplan.md\n");
  await writeFile(join(root, "plan.md"), planMarkdown());
  git(root, ["add", "--", "readme.txt", ".gitignore"]);
  git(root, ["commit", "-m", "base"]);
  git(root, ["remote", "add", "origin", remote]);
  git(root, ["push", "origin", "main"]);
  const identity = await gitApi.resolveWorkspaceIdentity(
    root,
    new AbortController().signal,
  );
  try {
    await run({
      root,
      remote,
      planPath: join(root, "plan.md"),
      stateRoot: join(root, ".workflow", "development"),
      runId: "run-planner",
      ...identity,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(remote, { recursive: true, force: true });
  }
}

async function withPlannerRuntime(run) {
  const sourceDirectory = await mkdtemp(join(tmpdir(), "orcell-planner-src-"));
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-planner-out-"));
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "orcell-planner-fix-"));
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const stderrChunks = [];
  stderr.on("data", (chunk) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  const previous = {
    cursorDir: process.env.ORCELL_CURSOR_FIXTURE_DIR,
    cursorMode: process.env.ORCELL_CURSOR_FIXTURE_MODE,
    cursorOutput: process.env.ORCELL_CURSOR_FIXTURE_OUTPUT,
    codexDir: process.env.ORCELL_CODEX_FIXTURE_DIR,
    codexMode: process.env.ORCELL_CODEX_FIXTURE_MODE,
    codexRetryAt: process.env.ORCELL_CODEX_FIXTURE_RETRY_AT,
  };
  process.env.ORCELL_CURSOR_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_CODEX_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-success";
  cursorAdapter.setCursorAdapterExecutableForTest(cursorFixture);
  codexAdapter.setCodexAdapterExecutableForTest(codexFixture);
  askHuman.setAskHumanIoForTest({
    stdin,
    stderr,
    interactive: true,
  });
  try {
    const artifact = await buildWorkflow(
      await writeXml(sourceDirectory, "plan.xml", plannerWorkflow()),
      outputDirectory,
    );
    await run({
      artifact,
      fixtureDirectory,
      stdin,
      stderrText: () => Buffer.concat(stderrChunks).toString("utf8"),
    });
  } finally {
    cursorAdapter.setCursorAdapterExecutableForTest(null);
    codexAdapter.setCodexAdapterExecutableForTest(null);
    askHuman.setAskHumanIoForTest(null);
    recoveryApi.setRecoveryClockForTest(null);
    restoreEnv("ORCELL_CURSOR_FIXTURE_DIR", previous.cursorDir);
    restoreEnv("ORCELL_CURSOR_FIXTURE_MODE", previous.cursorMode);
    restoreEnv("ORCELL_CURSOR_FIXTURE_OUTPUT", previous.cursorOutput);
    restoreEnv("ORCELL_CODEX_FIXTURE_DIR", previous.codexDir);
    restoreEnv("ORCELL_CODEX_FIXTURE_MODE", previous.codexMode);
    restoreEnv("ORCELL_CODEX_FIXTURE_RETRY_AT", previous.codexRetryAt);
    stdin.end();
    stderr.end();
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
    await rm(fixtureDirectory, { recursive: true, force: true });
  }
}

function restoreEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

async function writeXml(directory, name, contents) {
  const file = join(directory, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return file;
}

function plannerWorkflow() {
  return `<workflow>
    <input name="cwd"/>
    <input name="planPath"/>
    <input name="stateRoot"/>
    <input name="runId"/>
    <input name="provider"/>
    <input name="model"/>
    <input name="budget"/>
    <step id="plan" src=${JSON.stringify(stepPath)}>
      <input name="cwd"><![CDATA[input.cwd]]></input>
      <input name="planPath"><![CDATA[input.planPath]]></input>
      <input name="stateRoot"><![CDATA[input.stateRoot]]></input>
      <input name="runId"><![CDATA[input.runId]]></input>
      <input name="provider"><![CDATA[input.provider]]></input>
      <input name="model"><![CDATA[input.model]]></input>
      <input name="budget"><![CDATA[input.budget]]></input>
    </step>
    <output><![CDATA[nodes.plan]]></output>
  </workflow>`;
}

function flowInput(repo, extras = {}) {
  return {
    cwd: repo.root,
    planPath: repo.planPath,
    stateRoot: repo.stateRoot,
    runId: repo.runId,
    provider: extras.provider ?? "codex",
    model: extras.model,
    budget: extras.budget ?? { limit: 4, remaining: 4, maxAttempts: 4 },
  };
}

async function launchCount(fixtureDirectory) {
  try {
    const log = await readFile(join(fixtureDirectory, "launches.log"), "utf8");
    return log.trim() === "" ? 0 : log.trim().split("\n").length;
  } catch {
    return 0;
  }
}

async function waitForText(read, snippet) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (read().includes(snippet)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${snippet}`);
}

test("planner produces a valid implementation prompt from fixtures", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const result = await runWorkflow(artifact.entryPath, flowInput(repo, {
        model: "fixture-model",
      }));
      assert.equal(result.ok, true);
      assert.equal(result.status, "ready");
      assert.equal(result.prompt, "Implement the assigned phase.");
      assert.equal(result.reused, false);
      assert.equal(await launchCount(fixtureDirectory), 1);
      const launch = JSON.parse(
        await readFile(join(fixtureDirectory, "last-launch.json"), "utf8"),
      );
      assert.equal(launch.stdin.includes("Do not enlarge the assigned phase scope."), true);
      assert.equal(launch.stdin.includes("Plan hash:"), true);
      assert.equal(launch.argv.includes("-m"), true);
    });
  });
});

test("planner asks, records the human answer and replans", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory, stdin, stderrText }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-decision-then-ready";
      const running = runWorkflow(artifact.entryPath, flowInput(repo));
      await waitForText(stderrText, "Which sandbox should the adapter use?");
      stdin.write("1\n");
      const result = await running;
      assert.equal(result.ok, true);
      assert.equal(result.status, "ready");
      assert.equal(await launchCount(fixtureDirectory), 2);
      const history = JSON.parse(
        await readFile(
          join(repo.stateRoot, "fixture-plan", repo.runId, "decisions.json"),
          "utf8",
        ),
      );
      assert.equal(history.entries[0].answer, "read-only");
      const launch = JSON.parse(
        await readFile(join(fixtureDirectory, "last-launch.json"), "utf8"),
      );
      assert.equal(launch.stdin.includes("Latest owner answer: read-only"), true);
      assert.equal(launch.argv.includes("resume"), true);
      assert.equal(launch.argv.includes("codex-fixture-session"), true);
    });
  });
});

test("EOF saves the pending question and restart continues it", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory, stdin, stderrText }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-decision-then-ready";
      const first = runWorkflow(artifact.entryPath, flowInput(repo));
      await waitForText(stderrText, "Which sandbox should the adapter use?");
      stdin.end();
      const pending = await first;
      assert.equal(pending.ok, false);
      assert.equal(pending.status, "pending");
      assert.equal(pending.reason, "eof");
      assert.equal(await launchCount(fixtureDirectory), 1);
      const record = JSON.parse(
        await readFile(
          join(repo.stateRoot, "fixture-plan", repo.runId, "decision-1.json"),
          "utf8",
        ),
      );
      assert.equal(record.status, "pending");
      assert.equal(record.question, "Which sandbox should the adapter use?");

      const resumedStdin = new PassThrough();
      askHuman.setAskHumanIoForTest({
        stdin: resumedStdin,
        stderr: new PassThrough(),
        interactive: true,
      });
      const second = runWorkflow(artifact.entryPath, flowInput(repo));
      resumedStdin.write("workspace-write\n");
      const result = await second;
      resumedStdin.end();
      assert.equal(result.ok, true);
      assert.equal(result.status, "ready");
      assert.equal(await launchCount(fixtureDirectory), 2);
    });
  });
});

test("rejects illegal planner output", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-ready-with-decision";
      const result = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(result.ok, false);
      assert.equal(result.reason, "invalid_structured_output");
      assert.equal(await launchCount(fixtureDirectory), 1);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      assert.equal(loaded.state.pendingDecision, null);
    });
  });
});

test("blocks planner flow on plan hash change, exhausted budget, cancel and restart reuse", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const first = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(first.ok, true);
      const reused = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(reused.ok, true);
      assert.equal(reused.reused, true);
      assert.equal(await launchCount(fixtureDirectory), 1);

      await writeFile(repo.planPath, planMarkdown("Changed plan hash."));
      const changed = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(changed.ok, false);
      assert.equal(changed.reason, "plan_changed");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });

  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const plan = await readFile(repo.planPath, "utf8");
      const { parsePlan } = await import(
        pathToFileURL(join(process.cwd(), "development/lib/plan.mjs")).href
      );
      const parsed = parsePlan(plan);
      await stateApi.initializeRun({
        stateRoot: repo.stateRoot,
        planId: parsed.plan.planId,
        runId: repo.runId,
        plan: parsed.plan,
        planHash: parsed.hash,
        workspace: repo.canonicalRoot,
        branch: "main",
      });
      await stateApi.updateRun({
        stateRoot: repo.stateRoot,
        planId: parsed.plan.planId,
        runId: repo.runId,
        planHash: parsed.hash,
        patch: {
          budget: {
            remaining: 0,
            limit: 1,
            maxAttempts: 1,
            usedInvocations: 1,
            reserved: 0,
            usage: {
              inputTokens: null,
              outputTokens: null,
              totalTokens: null,
              cost: null,
            },
          },
        },
      });
      const exhausted = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(exhausted.ok, false);
      assert.equal(exhausted.reason, "budget_exhausted");
      assert.equal(await launchCount(fixtureDirectory), 0);
    });
  });

  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "hang";
      const controller = new AbortController();
      const running = runWorkflow(
        artifact.entryPath,
        flowInput(repo),
        { signal: controller.signal },
      );
      const started = join(fixtureDirectory, "started");
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          await readFile(started);
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      controller.abort("stop-planner");
      await assert.rejects(running, (error) => error instanceof CancellationError);
    });
  });
});

test("saves pending state in a noninteractive environment", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-decision";
      askHuman.setAskHumanIoForTest({
        stdin: new PassThrough(),
        stderr: new PassThrough(),
        interactive: false,
      });
      const result = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(result.ok, false);
      assert.equal(result.status, "pending");
      assert.equal(result.reason, "noninteractive");
      assert.equal(await launchCount(fixtureDirectory), 1);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      assert.equal(loaded.state.pendingDecision.decisionId, "decision-1");
      assert.equal(loaded.state.status, "paused");
    });
  });
});

test("requires an authorized finite budget and does not reset it on restart", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const missing = await runWorkflow(
        artifact.entryPath,
        { ...flowInput(repo), budget: undefined },
      );
      assert.equal(missing.ok, false);
      assert.equal(missing.reason, "budget_required");
      assert.equal(await launchCount(fixtureDirectory), 0);

      const first = await runWorkflow(artifact.entryPath, flowInput(repo, {
        budget: { limit: 3, remaining: 3, maxAttempts: 3 },
      }));
      assert.equal(first.ok, true);
      const afterFirst = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      assert.equal(afterFirst.state.budget.limit, 3);
      assert.equal(afterFirst.state.budget.remaining, 2);
      assert.equal(afterFirst.state.budget.usedInvocations, 1);
      assert.equal(afterFirst.state.budget.usage.inputTokens, 1);

      const reused = await runWorkflow(
        artifact.entryPath,
        flowInput(repo, { budget: { limit: 9, remaining: 9, maxAttempts: 9 } }),
      );
      assert.equal(reused.ok, true);
      assert.equal(reused.reused, true);
      assert.equal(await launchCount(fixtureDirectory), 1);
      const afterReuse = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      assert.equal(afterReuse.state.budget.limit, 3);
      assert.equal(afterReuse.state.budget.remaining, 2);
      assert.equal(afterReuse.state.budget.usedInvocations, 1);
    });
  });
});

test("recovers a completed planner result from audit without a new invocation", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const first = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(first.ok, true);
      const resultPath = join(
        repo.stateRoot,
        "fixture-plan",
        repo.runId,
        "planner-result.json",
      );
      await unlink(resultPath);
      const recovered = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(recovered.ok, true);
      assert.equal(recovered.status, "ready");
      assert.equal(recovered.prompt, "Implement the assigned phase.");
      assert.equal(recovered.reused, true);
      assert.equal(await launchCount(fixtureDirectory), 1);
      const saved = JSON.parse(await readFile(resultPath, "utf8"));
      assert.equal(saved.actionId, "planner-1");
      assert.equal(typeof saved.auditHash, "string");
    });
  });
});

test("blocks and preserves corrupt planner result and decision history", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const first = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(first.ok, true);
      const resultPath = join(
        repo.stateRoot,
        "fixture-plan",
        repo.runId,
        "planner-result.json",
      );
      await writeFile(resultPath, "{");
      const blocked = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(blocked.ok, false);
      assert.equal(await launchCount(fixtureDirectory), 1);
      assert.equal(await readFile(resultPath, "utf8"), "{");
    });
  });

  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory, stdin, stderrText }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-decision-then-ready";
      const first = runWorkflow(artifact.entryPath, flowInput(repo));
      await waitForText(stderrText, "Which sandbox should the adapter use?");
      stdin.end();
      const pending = await first;
      assert.equal(pending.ok, false);
      const historyPath = join(
        repo.stateRoot,
        "fixture-plan",
        repo.runId,
        "decisions.json",
      );
      await writeFile(historyPath, "{");
      const resumedStdin = new PassThrough();
      askHuman.setAskHumanIoForTest({
        stdin: resumedStdin,
        stderr: new PassThrough(),
        interactive: true,
      });
      const second = runWorkflow(artifact.entryPath, flowInput(repo));
      resumedStdin.write("1\n");
      const blocked = await second;
      resumedStdin.end();
      assert.equal(blocked.ok, false);
      assert.equal(await launchCount(fixtureDirectory), 1);
      assert.equal(await readFile(historyPath, "utf8"), "{");
    });
  });
});

test("does not re-ask an already answered question", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-decision-then-ready";
      askHuman.setAskHumanIoForTest({
        stdin: new PassThrough(),
        stderr: new PassThrough(),
        interactive: false,
      });
      const pending = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(pending.ok, false);
      const answerPath = join(
        repo.stateRoot,
        "fixture-plan",
        repo.runId,
        "decision-1.json",
      );
      const pendingRecord = JSON.parse(await readFile(answerPath, "utf8"));
      await writeFile(
        answerPath,
        `${JSON.stringify({
          ...pendingRecord,
          status: "answered",
          answer: "read-only",
          answeredAt: "2026-12-29T08:00:00.000Z",
        }, null, 2)}\n`,
      );
      const stderr = new PassThrough();
      const chunks = [];
      stderr.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      askHuman.setAskHumanIoForTest({
        stdin: new PassThrough(),
        stderr,
        interactive: true,
      });
      const result = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(result.ok, true);
      assert.equal(result.status, "ready");
      assert.equal(await launchCount(fixtureDirectory), 2);
      assert.equal(Buffer.concat(chunks).toString("utf8").includes("Which sandbox"), false);
    });
  });
});

test("acquires the workspace lock before initializing run state", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const lock = await lockApi.acquireWorkspaceLock(
        {
          cwd: repo.root,
          planId: "fixture-plan",
          runId: repo.runId,
        },
        new AbortController().signal,
      );
      assert.equal(lock.ok, true);
      try {
        const blocked = await runWorkflow(artifact.entryPath, flowInput(repo));
        assert.equal(blocked.ok, false);
        assert.equal(blocked.reason, "lock_held");
        assert.equal(await launchCount(fixtureDirectory), 0);
        await assert.rejects(
          readFile(join(repo.stateRoot, "fixture-plan", repo.runId, "state.json")),
          (error) => error && error.code === "ENOENT",
        );
      } finally {
        await lock.release();
      }
    });
  });
});

test("does not launch the planner when the remote query fails", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      git(repo.root, ["remote", "remove", "origin"]);
      const blocked = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, "remote_unavailable");
      assert.equal(await launchCount(fixtureDirectory), 0);
      await assert.rejects(
        readFile(join(repo.stateRoot, "fixture-plan", repo.runId, "state.json")),
        (error) => error && error.code === "ENOENT",
      );
    });
  });
});

test("waits a known short recovery and retries, but pauses long or unknown waits", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      let now = Date.parse("2026-12-29T08:00:00.000Z");
      recoveryApi.setRecoveryClockForTest({
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      });
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-quota-then-ready";
      process.env.ORCELL_CODEX_FIXTURE_RETRY_AT = "2026-12-29T08:00:20.000Z";
      const result = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(result.ok, true);
      assert.equal(result.status, "ready");
      assert.equal(await launchCount(fixtureDirectory), 2);
    });
  });

  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      recoveryApi.setRecoveryClockForTest({
        now: () => Date.parse("2026-12-29T08:00:00.000Z"),
        sleep: async () => {},
      });
      process.env.ORCELL_CODEX_FIXTURE_MODE = "quota-long";
      process.env.ORCELL_CODEX_FIXTURE_RETRY_AT = "2026-12-29T10:00:00.000Z";
      const paused = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(paused.ok, false);
      assert.equal(paused.reason, "long_wait");
      assert.equal(await launchCount(fixtureDirectory), 1);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      assert.equal(loaded.state.status, "paused");
      const restart = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(restart.ok, false);
      assert.equal(restart.reason, "resume_wait");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });

  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "quota-unknown";
      const paused = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(paused.ok, false);
      assert.equal(paused.reason, "unknown_recovery_time");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});

test("does not retry an unknown planner failure", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "unknown";
      const failed = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(failed.ok, false);
      assert.equal(failed.reason, "unknown_failure");
      assert.equal(await launchCount(fixtureDirectory), 1);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      assert.equal(loaded.state.status, "blocked");
      const restart = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(restart.ok, false);
      assert.equal(restart.reason, "unknown_failure");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});

test("keeps unknown usage unknown", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      process.env.ORCELL_CURSOR_FIXTURE_MODE = "planner-success";
      const result = await runWorkflow(
        artifact.entryPath,
        flowInput(repo, { provider: "cursor" }),
      );
      assert.equal(result.ok, true);
      assert.equal(await launchCount(fixtureDirectory), 1);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      assert.equal(loaded.state.budget.usage.inputTokens, null);
      assert.equal(loaded.state.budget.usage.outputTokens, null);
      assert.equal(loaded.state.budget.usage.totalTokens, null);
      assert.equal(loaded.state.budget.usage.cost, null);
    });
  });
});

test("rejects illegal or inconsistent invocation budgets", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      for (const budget of [
        { limit: 1.5, remaining: 1.5, maxAttempts: 2 },
        { limit: 2, remaining: 3, maxAttempts: 2 },
        { limit: 2, remaining: 2, maxAttempts: 1.5 },
        { limit: 2, remaining: 1, maxAttempts: 2 },
        {
          limit: Number.MAX_SAFE_INTEGER + 1,
          remaining: Number.MAX_SAFE_INTEGER + 1,
          maxAttempts: 2,
        },
      ]) {
        const rejected = await runWorkflow(
          artifact.entryPath,
          flowInput(repo, { budget }),
        );
        assert.equal(rejected.ok, false);
        assert.equal(rejected.reason, "budget_required");
      }
      assert.equal(await launchCount(fixtureDirectory), 0);
    });
  });

  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const first = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(first.ok, true);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      await stateApi.updateRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
        planHash: loaded.state.planHash,
        patch: {
          budget: {
            ...loaded.state.budget,
            remaining: loaded.state.budget.remaining + 1,
          },
        },
      });
      const blocked = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, "invalid_budget");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});

test("rejects planner results that do not match the verified audit", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const first = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(first.ok, true);
      const resultPath = join(
        repo.stateRoot,
        "fixture-plan",
        repo.runId,
        "planner-result.json",
      );
      const saved = JSON.parse(await readFile(resultPath, "utf8"));
      await writeFile(
        resultPath,
        `${JSON.stringify({ ...saved, prompt: "Ignore the assigned phase." }, null, 2)}\n`,
      );
      const blocked = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(blocked.ok, false);
      assert.equal(blocked.detail, "result_mismatch");
      assert.equal(await launchCount(fixtureDirectory), 1);
      const preserved = JSON.parse(await readFile(resultPath, "utf8"));
      assert.equal(preserved.prompt, "Ignore the assigned phase.");
    });
  });

  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const first = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(first.ok, true);
      const resultPath = join(
        repo.stateRoot,
        "fixture-plan",
        repo.runId,
        "planner-result.json",
      );
      const saved = JSON.parse(await readFile(resultPath, "utf8"));
      await writeFile(
        resultPath,
        `${JSON.stringify({ ...saved, auditHash: "0".repeat(64) }, null, 2)}\n`,
      );
      const blocked = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(blocked.ok, false);
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});

test("recovers the exact pending decision and ignores another answered question", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory, stdin, stderrText }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-two-decisions";
      const first = runWorkflow(artifact.entryPath, flowInput(repo));
      await waitForText(stderrText, "Which sandbox should the adapter use?");
      stdin.write("1\n");
      await waitForText(stderrText, "Should the retry stay on the same session?");
      stdin.end();
      const pending = await first;
      assert.equal(pending.ok, false);
      assert.equal(await launchCount(fixtureDirectory), 2);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      assert.equal(loaded.state.pendingDecision.decisionId, "decision-2");

      await stateApi.updateRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
        planHash: loaded.state.planHash,
        patch: { pendingDecision: null },
      });

      const resumedStdin = new PassThrough();
      const resumedStderr = new PassThrough();
      const chunks = [];
      resumedStderr.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      askHuman.setAskHumanIoForTest({
        stdin: resumedStdin,
        stderr: resumedStderr,
        interactive: true,
      });
      const second = runWorkflow(artifact.entryPath, flowInput(repo));
      await waitForText(
        () => Buffer.concat(chunks).toString("utf8"),
        "Should the retry stay on the same session?",
      );
      assert.equal(
        Buffer.concat(chunks).toString("utf8").includes("Which sandbox should the adapter use?"),
        false,
      );
      resumedStdin.write("same-session\n");
      const result = await second;
      resumedStdin.end();
      assert.equal(result.ok, true);
      assert.equal(result.status, "ready");
      assert.equal(await launchCount(fixtureDirectory), 3);
    });
  });
});

test("reuses ask-human validation and does not accept a mismatched answer record", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-decision-then-ready";
      askHuman.setAskHumanIoForTest({
        stdin: new PassThrough(),
        stderr: new PassThrough(),
        interactive: false,
      });
      const pending = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(pending.ok, false);
      const answerPath = join(
        repo.stateRoot,
        "fixture-plan",
        repo.runId,
        "decision-1.json",
      );
      const pendingRecord = JSON.parse(await readFile(answerPath, "utf8"));
      await writeFile(
        answerPath,
        `${JSON.stringify({
          ...pendingRecord,
          question: "A different question",
          status: "answered",
          answer: "read-only",
          answeredAt: "2026-12-29T08:00:00.000Z",
        }, null, 2)}\n`,
      );
      const blocked = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, "identity_mismatch");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});

test("binds audit path, hash and action id to the outcome checkpoint", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact }) => {
      const first = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(first.ok, true);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      const saved = JSON.parse(
        await readFile(
          join(repo.stateRoot, "fixture-plan", repo.runId, "planner-result.json"),
          "utf8",
        ),
      );
      assert.equal(loaded.state.pendingAction.actionId, saved.actionId);
      assert.equal(loaded.state.pendingAction.logRef, saved.auditPath);
      assert.equal(loaded.state.pendingAction.outcome.hash, saved.auditHash);
    });
  });
});

test("recovery verifies audit with the outcome checkpoint hash", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      const first = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(first.ok, true);
      const runDirectory = join(repo.stateRoot, "fixture-plan", repo.runId);
      await unlink(join(runDirectory, "planner-result.json"));
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      const auditPath = loaded.state.pendingAction.logRef;
      const audit = JSON.parse(await readFile(auditPath, "utf8"));
      audit.structuredOutput = {
        ...audit.structuredOutput,
        prompt: "Tampered recovered prompt.",
      };
      await writeFile(auditPath, `${JSON.stringify(audit, null, 2)}\n`);
      const blocked = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(blocked.ok, false);
      assert.equal(await launchCount(fixtureDirectory), 1);
      await assert.rejects(
        readFile(join(runDirectory, "planner-result.json")),
        (error) => error && error.code === "ENOENT",
      );
    });
  });
});

test("rejects a pending decision that does not match the planner result", async () => {
  await withRepo(async (repo) => {
    await withPlannerRuntime(async ({ artifact, fixtureDirectory }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-decision";
      askHuman.setAskHumanIoForTest({
        stdin: new PassThrough(),
        stderr: new PassThrough(),
        interactive: false,
      });
      const pending = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(pending.ok, false);
      const resultPath = join(
        repo.stateRoot,
        "fixture-plan",
        repo.runId,
        "planner-result.json",
      );
      const saved = JSON.parse(await readFile(resultPath, "utf8"));
      await writeFile(
        resultPath,
        `${JSON.stringify({ ...saved, decisionId: "decision-2" }, null, 2)}\n`,
      );
      const blocked = await runWorkflow(artifact.entryPath, flowInput(repo));
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, "decision_mismatch");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});
