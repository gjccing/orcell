import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "./fixtures/run-files.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { CancellationError, buildWorkflow, runWorkflow } from "orcell";

const cursorAdapterPath = join(process.cwd(), "development/steps/cursor.mjs");
const codexAdapterPath = join(process.cwd(), "development/steps/codex.mjs");
const cursorFixture = join(process.cwd(), "tests/fixtures/cursor-agent.mjs");
const codexFixture = join(process.cwd(), "tests/fixtures/codex-agent.mjs");
const verifyWork = join(process.cwd(), "tests/fixtures/verify-work.mjs");
const cursorAdapter = await import(pathToFileURL(cursorAdapterPath).href);
const codexAdapter = await import(pathToFileURL(codexAdapterPath).href);
const gitApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/git-workspace.mjs")).href
);
const stateApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/run-state.mjs")).href
);
const planApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/plan.mjs")).href
);

const stepPaths = {
  implement: join(process.cwd(), "development/steps/implement.mjs"),
  verify: join(process.cwd(), "development/steps/verify.mjs"),
  review: join(process.cwd(), "development/steps/review.mjs"),
  fix: join(process.cwd(), "development/steps/fix.mjs"),
  git: join(process.cwd(), "development/steps/git-operation.mjs"),
  planner: join(process.cwd(), "development/steps/plan-phase.mjs"),
};

await chmod(cursorFixture, 0o755);
await chmod(codexFixture, 0o755);

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  }).trim();
}

function planMarkdown() {
  return `# Fixture

## Manifest

\`\`\`json
{
  "planId": "fixture-plan",
  "phases": [
    {
      "phaseId": "fixture.1",
      "goal": "Implement and review a fixture change.",
      "scope": "Local fixtures only.",
      "constraints": "No paid calls.",
      "acceptance": ["The fixture operations complete."]
    }
  ]
}
\`\`\`
`;
}

async function withRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "orcell-phase-ops-"));
  const remote = await mkdtemp(join(tmpdir(), "orcell-phase-ops-remote-"));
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
      runId: "run-phase",
      baseSha: git(root, ["rev-parse", "HEAD"]),
      ...identity,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(remote, { recursive: true, force: true });
  }
}

async function writeXml(directory, name, contents) {
  const file = join(directory, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return file;
}

function operationWorkflow(stepPath) {
  return `<workflow>
    <input name="request"/>
    <step id="op" src=${JSON.stringify(stepPath)}>
      <input name="request"><![CDATA[input.request]]></input>
    </step>
    <output><![CDATA[nodes.op]]></output>
  </workflow>`;
}

function plannerWorkflow(stepPath) {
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

async function withRuntime(run) {
  const sourceDirectory = await mkdtemp(join(tmpdir(), "orcell-phase-src-"));
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-phase-out-"));
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "orcell-phase-fix-"));
  const previous = {
    cursorDir: process.env.ORCELL_CURSOR_FIXTURE_DIR,
    cursorMode: process.env.ORCELL_CURSOR_FIXTURE_MODE,
    codexDir: process.env.ORCELL_CODEX_FIXTURE_DIR,
    codexMode: process.env.ORCELL_CODEX_FIXTURE_MODE,
  };
  process.env.ORCELL_CURSOR_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_CODEX_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-fail-tests";
  process.env.ORCELL_CURSOR_FIXTURE_MODE = "implement-fail-tests";
  cursorAdapter.setCursorAdapterExecutableForTest(cursorFixture);
  codexAdapter.setCodexAdapterExecutableForTest(codexFixture);
  try {
    const artifacts = {};
    for (const [name, stepPath] of Object.entries(stepPaths)) {
      const xml =
        name === "planner" ? plannerWorkflow(stepPath) : operationWorkflow(stepPath);
      artifacts[name] = await buildWorkflow(
        await writeXml(sourceDirectory, `${name}.xml`, xml),
        join(outputDirectory, name),
      );
    }
    const ops = {
      runImplement: (request, signal) =>
        runWorkflow(artifacts.implement.entryPath, { request }, signal ? { signal } : {}),
      runVerify: (request, signal) =>
        runWorkflow(artifacts.verify.entryPath, { request }, signal ? { signal } : {}),
      runReview: (request, signal) =>
        runWorkflow(artifacts.review.entryPath, { request }, signal ? { signal } : {}),
      runFix: (request, signal) =>
        runWorkflow(artifacts.fix.entryPath, { request }, signal ? { signal } : {}),
      runGitOperation: (request, signal) =>
        runWorkflow(artifacts.git.entryPath, { request }, signal ? { signal } : {}),
      runPlannerFlow: (request, signal) =>
        runWorkflow(artifacts.planner.entryPath, request, signal ? { signal } : {}),
    };
    await run({ fixtureDirectory, ops });
  } finally {
    cursorAdapter.setCursorAdapterExecutableForTest(null);
    codexAdapter.setCodexAdapterExecutableForTest(null);
    restoreEnv("ORCELL_CURSOR_FIXTURE_DIR", previous.cursorDir);
    restoreEnv("ORCELL_CURSOR_FIXTURE_MODE", previous.cursorMode);
    restoreEnv("ORCELL_CODEX_FIXTURE_DIR", previous.codexDir);
    restoreEnv("ORCELL_CODEX_FIXTURE_MODE", previous.codexMode);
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

function baseRequest(repo, extras = {}) {
  return {
    cwd: repo.root,
    planPath: repo.planPath,
    stateRoot: repo.stateRoot,
    runId: repo.runId,
    provider: extras.provider ?? "codex",
    model: extras.model ?? "fixture-model",
    budget: extras.budget ?? { limit: 8, remaining: 8, maxAttempts: 8 },
    prompt: extras.prompt ?? "Implement the assigned phase.",
    ...extras,
  };
}

function authorization(repo, extras = {}) {
  return {
    granted: true,
    workspace: repo.canonicalRoot,
    branch: "main",
    baseSha: extras.baseSha ?? repo.baseSha,
    allowedFiles: extras.allowedFiles ?? ["work.txt", "review-fix.txt"],
    remote: "origin",
    remoteBranch: "main",
    operations: ["stage", "commit", "push"],
    ...extras,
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

async function lastLaunch(fixtureDirectory) {
  return JSON.parse(
    await readFile(join(fixtureDirectory, "last-launch.json"), "utf8"),
  );
}

async function initializeFixtureRun(repo) {
  const plan = await planApi.loadPlan(repo.planPath);
  const initialized = await stateApi.initializeRun({
    stateRoot: repo.stateRoot,
    planId: plan.plan.planId,
    runId: repo.runId,
    planHash: plan.hash,
    plan: plan.plan,
    workspace: repo.canonicalRoot,
    branch: "main",
  });
  assert.equal(initialized.ok, true);
  repo.planHash = plan.hash;
  return initialized.state;
}

function runRef(repo) {
  return {
    stateRoot: repo.stateRoot,
    planId: "fixture-plan",
    runId: repo.runId,
    planHash: repo.planHash,
  };
}

function runDirectory(repo) {
  return stateApi.runStateDirectory(repo.stateRoot, "fixture-plan", repo.runId);
}

async function commitCandidate(repo, ops, extras = {}) {
  const staged = await ops.runGitOperation(
    baseRequest(repo, {
      kind: "git_stage",
      files: extras.files ?? ["work.txt"],
      authorization: authorization(repo, extras),
      expectedHead: extras.expectedHead ?? repo.baseSha,
    }),
  );
  assert.equal(staged.ok, true);
  const verified = await ops.runVerify(
    baseRequest(repo, {
      commands: [{ executable: process.execPath, args: [verifyWork] }],
    }),
  );
  assert.equal(verified.ok, true);
  const committed = await ops.runGitOperation(
    baseRequest(repo, {
      kind: "git_commit",
      message: extras.message ?? "candidate",
      evidence: verified.evidence,
      authorization: authorization(repo, extras),
      expectedHead: extras.expectedHead ?? repo.baseSha,
    }),
  );
  assert.equal(committed.ok, true);
  return committed.candidateSha;
}

test("implement succeeds, verification fails, fix repairs, verification passes", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      const implemented = await ops.runImplement(baseRequest(repo));
      assert.equal(implemented.ok, true);
      assert.equal(git(repo.root, ["rev-parse", "HEAD"]), repo.baseSha);
      assert.equal(await readFile(join(repo.root, "work.txt"), "utf8"), "fail\n");

      const failed = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(failed.ok, false);
      assert.equal(failed.reason, "check_failed");
      assert.equal(failed.summary.excerpt.includes("expected pass, got fail"), true);
      assert.equal(failed.summary.command.includes("verify-work.mjs"), true);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-success";
      const fixed = await ops.runFix(baseRequest(repo, { source: "verification" }));
      assert.equal(fixed.ok, true);
      const launch = await lastLaunch(fixtureDirectory);
      assert.equal(launch.stdin.includes("VERIFICATION FAILURE"), true);
      assert.equal(launch.stdin.includes("Do not commit, push"), true);
      assert.equal(await readFile(join(repo.root, "work.txt"), "utf8"), "pass\n");

      const passed = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(passed.ok, true);
      const reused = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(reused.ok, true);
      assert.equal(reused.reused, true);
    });
  });
});

test("review changes requested, fix repairs, review passes", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      const implemented = await ops.runImplement(baseRequest(repo));
      assert.equal(implemented.ok, true);
      const verified = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(verified.ok, true);
      const candidateSha = await commitCandidate(repo, ops);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-changes";
      const reviewed = await ops.runReview(
        baseRequest(repo, {
          candidateSha,
          baseSha: repo.baseSha,
          prompt: "Review the supplied candidate.",
        }),
      );
      assert.equal(reviewed.ok, false);
      assert.equal(reviewed.verdict, "CHANGES_REQUESTED");
      assert.equal(reviewed.findings.length, 1);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-success";
      const fixed = await ops.runFix(baseRequest(repo, { source: "review" }));
      assert.equal(fixed.ok, true);
      const launch = await lastLaunch(fixtureDirectory);
      assert.equal(launch.stdin.includes("REVIEW FINDINGS"), true);
      assert.equal(launch.argv.includes("resume"), true);
      assert.equal(launch.argv.includes("codex-implementer-session"), true);

      const reverified = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(reverified.ok, true);
      const nextSha = await commitCandidate(repo, ops, {
        files: ["review-fix.txt"],
        expectedHead: candidateSha,
        baseSha: candidateSha,
        message: "review-fix",
      });

      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
      const passed = await ops.runReview(
        baseRequest(repo, {
          candidateSha: nextSha,
          baseSha: repo.baseSha,
        }),
      );
      assert.equal(passed.ok, true);
      assert.equal(passed.verdict, "PASS");
      const reused = await ops.runReview(
        baseRequest(repo, {
          candidateSha: nextSha,
          baseSha: repo.baseSha,
        }),
      );
      assert.equal(reused.reused, true);
      assert.equal(reused.verdict, "PASS");
    });
  });
});

test("isolates and resumes planner, implementer and reviewer sessions", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-success";
      const planned = await ops.runPlannerFlow({
        cwd: repo.root,
        planPath: repo.planPath,
        stateRoot: repo.stateRoot,
        runId: repo.runId,
        provider: "codex",
        model: "fixture-model",
        budget: { limit: 8, remaining: 8, maxAttempts: 8 },
      });
      assert.equal(planned.ok, true);
      const plannerLaunch = await lastLaunch(fixtureDirectory);
      assert.equal(plannerLaunch.argv.includes("codex-fixture-session"), false);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      const implemented = await ops.runImplement(baseRequest(repo));
      assert.equal(implemented.ok, true);
      const implementLaunch = await lastLaunch(fixtureDirectory);
      assert.equal(implementLaunch.argv.includes("resume"), false);
      assert.equal(implementLaunch.argv.includes("codex-fixture-session"), false);

      const verified = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(verified.ok, true);
      const candidateSha = await commitCandidate(repo, ops);
      const mixed = await ops.runReview(
        baseRequest(repo, {
          candidateSha,
          baseSha: repo.baseSha,
          sessionId: "codex-implementer-session",
        }),
      );
      assert.equal(mixed.ok, false);
      assert.equal(mixed.reason, "session_mismatch");

      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-changes";
      const reviewed = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(reviewed.verdict, "CHANGES_REQUESTED");
      const reviewLaunch = await lastLaunch(fixtureDirectory);
      assert.equal(reviewLaunch.argv.includes("codex-implementer-session"), false);
      assert.equal(reviewLaunch.argv.includes("codex-fixture-session"), false);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-success";
      const switched = await ops.runFix(
        baseRequest(repo, { source: "review", provider: "cursor" }),
      );
      assert.equal(switched.ok, false);
      assert.equal(switched.reason, "provider_mismatch");

      const fixed = await ops.runFix(baseRequest(repo, { source: "review" }));
      assert.equal(fixed.ok, true);
      const fixLaunch = await lastLaunch(fixtureDirectory);
      assert.equal(fixLaunch.argv.includes("codex-implementer-session"), true);
    });
  });
});

test("rejects illegal reviewer output and blocks SHA or workspace changes", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      assert.equal(
        (
          await ops.runVerify(
            baseRequest(repo, {
              commands: [{ executable: process.execPath, args: [verifyWork] }],
            }),
          )
        ).ok,
        true,
      );
      const candidateSha = await commitCandidate(repo, ops);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "missing-field";
      const illegal = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(illegal.ok, false);
      assert.equal(illegal.reason, "invalid_structured_output");

      await writeFile(join(repo.root, "work.txt"), "dirty\n");
      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
      const dirty = await ops.runReview(
        baseRequest(repo, {
          candidateSha,
          baseSha: repo.baseSha,
          retry: true,
        }),
      );
      assert.equal(dirty.ok, false);
      assert.equal(dirty.reason, "workspace_changed");

      git(repo.root, ["checkout", "--", "work.txt"]);
      await writeFile(join(repo.root, "extra.txt"), "moved\n");
      git(repo.root, ["add", "--", "extra.txt"]);
      git(repo.root, ["commit", "-m", "moved"]);
      const moved = await ops.runReview(
        baseRequest(repo, {
          candidateSha,
          baseSha: repo.baseSha,
          retry: true,
        }),
      );
      assert.equal(moved.ok, false);
      assert.equal(
        moved.reason === "candidate_mismatch" ||
          moved.reason === "environment_mismatch" ||
          moved.reason === "head_mismatch",
        true,
      );
    });
  });
});

test("does not relaunch after budget exhaustion or interrupted implement", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      const first = await ops.runImplement(
        baseRequest(repo, { budget: { limit: 1, remaining: 1, maxAttempts: 2 } }),
      );
      assert.equal(first.ok, true);
      assert.equal(
        (
          await ops.runVerify(
            baseRequest(repo, {
              commands: [{ executable: process.execPath, args: [verifyWork] }],
            }),
          )
        ).ok,
        true,
      );
      const candidateSha = await commitCandidate(repo, ops);
      const exhausted = await ops.runReview(
        baseRequest(repo, {
          budget: { limit: 1, remaining: 1, maxAttempts: 2 },
          candidateSha,
          baseSha: repo.baseSha,
        }),
      );
      assert.equal(exhausted.ok, false);
      assert.equal(
        exhausted.reason === "budget_exhausted" || exhausted.reason === "retry_limit",
        true,
      );
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });

  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "hang";
      const controller = new AbortController();
      const running = ops.runImplement(baseRequest(repo), controller.signal);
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
      controller.abort("stop-implement");
      await assert.rejects(running, (error) => error instanceof CancellationError);
      const loaded = await stateApi.loadRun({
        stateRoot: repo.stateRoot,
        planId: "fixture-plan",
        runId: repo.runId,
      });
      assert.equal(loaded.unfinishedIntent, true);
      const resumed = await ops.runImplement(
        baseRequest(repo, { restart: true }),
      );
      assert.equal(resumed.ok, false);
      assert.equal(resumed.reason, "unfinished_intent");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});

test("rejects illegal implementer output", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-illegal";
      const illegal = await ops.runImplement(baseRequest(repo));
      assert.equal(illegal.ok, false);
      assert.equal(illegal.reason, "invalid_structured_output");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});

test("does not initialize a missing run or continue past a pending decision", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      const missing = await ops.runImplement(baseRequest(repo));
      assert.equal(missing.ok, false);
      assert.equal(missing.reason, "missing");
      assert.equal(await launchCount(fixtureDirectory), 0);

      await initializeFixtureRun(repo);
      const marked = await stateApi.updateRun({
        ...runRef(repo),
        patch: { pendingDecision: { decisionId: "decision-1", logRef: null } },
      });
      assert.equal(marked.ok, true);
      const blocked = await ops.runImplement(baseRequest(repo));
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, "pending_decision");
      assert.equal(await launchCount(fixtureDirectory), 0);
    });
  });
});

test("recovers a completed implement from audit when the result cache is missing or damaged", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      const implemented = await ops.runImplement(baseRequest(repo));
      assert.equal(implemented.ok, true);
      assert.equal(await launchCount(fixtureDirectory), 1);

      const missing = await ops.runImplement(baseRequest(repo));
      assert.equal(missing.ok, true);
      assert.equal(missing.reused, true);
      assert.equal(await launchCount(fixtureDirectory), 1);

      await writeFile(join(runDirectory(repo), "implement-result.json"), "{");
      const damaged = await ops.runImplement(baseRequest(repo));
      assert.equal(damaged.ok, true);
      assert.equal(damaged.reused, true);
      assert.equal(await launchCount(fixtureDirectory), 1);

      await writeFile(
        join(runDirectory(repo), "implement-result.json"),
        `${JSON.stringify({ ok: true, actionId: "forged", summary: "forged" }, null, 2)}\n`,
      );
      const forged = await ops.runImplement(baseRequest(repo));
      assert.equal(forged.ok, true);
      assert.equal(forged.reused, true);
      assert.equal(forged.summary, "Implemented the assigned change.");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});

test("does not reuse verification for different commands or a changed fingerprint", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      const first = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(first.ok, true);
      const reused = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(reused.reused, true);

      const other = await ops.runVerify(
        baseRequest(repo, {
          commands: [
            { executable: process.execPath, args: [verifyWork] },
            { executable: process.execPath, args: ["-e", "process.exit(0)"] },
          ],
        }),
      );
      assert.equal(other.ok, true);
      assert.equal(other.reused, false);

      await writeFile(join(repo.root, "work.txt"), "changed\n");
      const changed = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(changed.ok, false);
      assert.equal(changed.reused === true, false);
    });
  });
});

test("binds fix to the verification or review that actually failed", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      const implemented = await ops.runImplement(baseRequest(repo));
      assert.equal(implemented.ok, true);
      const failed = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(failed.ok, false);

      await writeFile(
        join(runDirectory(repo), "verify-result.json"),
        `${JSON.stringify({ ok: false, summary: { excerpt: "stale" } }, null, 2)}\n`,
      );
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-success";
      const mismatched = await ops.runFix(baseRequest(repo, { source: "review" }));
      assert.equal(mismatched.ok, false);
      assert.equal(mismatched.reason, "failure_mismatch");

      const fixed = await ops.runFix(baseRequest(repo, { source: "verification" }));
      assert.equal(fixed.ok, true);
      const launch = await lastLaunch(fixtureDirectory);
      assert.equal(launch.stdin.includes("expected pass, got fail"), true);
      assert.equal(launch.stdin.includes("stale"), false);
    });
  });
});

test("review uses the confirmed candidate and successful verification evidence", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      assert.equal(
        (
          await ops.runVerify(
            baseRequest(repo, {
              commands: [{ executable: process.execPath, args: [verifyWork] }],
            }),
          )
        ).ok,
        true,
      );
      const candidateSha = await commitCandidate(repo, ops);
      const launches = await launchCount(fixtureDirectory);

      const replaced = await ops.runReview(
        baseRequest(repo, {
          candidateSha: repo.baseSha,
          baseSha: repo.baseSha,
        }),
      );
      assert.equal(replaced.ok, false);
      assert.equal(replaced.reason, "candidate_mismatch");
      assert.equal(await launchCount(fixtureDirectory), launches);

      const cleared = await stateApi.updateRun({
        ...runRef(repo),
        patch: { testEvidence: null },
      });
      assert.equal(cleared.ok, true);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
      const unverified = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(unverified.ok, false);
      assert.equal(unverified.reason, "verification_required");
      assert.equal(await launchCount(fixtureDirectory), launches);
    });
  });
});

test("git reuse rejects a different kind, failed outcome, or missing authorization", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      const staged = await ops.runGitOperation(
        baseRequest(repo, {
          kind: "git_stage",
          actionId: "git_stage-1",
          files: ["work.txt"],
          authorization: authorization(repo),
          expectedHead: repo.baseSha,
        }),
      );
      assert.equal(staged.ok, true);

      const wrongKind = await ops.runGitOperation(
        baseRequest(repo, {
          kind: "git_commit",
          actionId: "git_stage-1",
          message: "candidate",
          authorization: authorization(repo),
          expectedHead: repo.baseSha,
        }),
      );
      assert.equal(wrongKind.ok, false);
      assert.equal(wrongKind.reason, "action_mismatch");

      const unauthorized = await ops.runGitOperation(
        baseRequest(repo, {
          kind: "git_stage",
          actionId: "git_stage-1",
          files: ["work.txt"],
          authorization: { ...authorization(repo), granted: false },
          expectedHead: repo.baseSha,
        }),
      );
      assert.equal(unauthorized.ok, false);
      assert.equal(unauthorized.reason, "unauthorized");

      const intent = await stateApi.saveIntent({
        ...runRef(repo),
        intent: { actionId: "git_commit-failed", kind: "git_commit" },
      });
      assert.equal(intent.ok, true);
      const failed = await stateApi.saveOutcome({
        ...runRef(repo),
        outcome: {
          actionId: "git_commit-failed",
          kind: "git_commit",
          result: "failed",
        },
      });
      assert.equal(failed.ok, true);
      const reusedFailed = await ops.runGitOperation(
        baseRequest(repo, {
          kind: "git_commit",
          actionId: "git_commit-failed",
          message: "candidate",
          authorization: authorization(repo),
          expectedHead: repo.baseSha,
        }),
      );
      assert.equal(reusedFailed.ok, false);
      assert.equal(reusedFailed.reason, "failed");
    });
  });
});

test("rejects an unconfirmed caller session and does not retry unknown failure", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      const unconfirmed = await ops.runImplement(
        baseRequest(repo, { sessionId: "codex-implementer-session" }),
      );
      assert.equal(unconfirmed.ok, false);
      assert.equal(unconfirmed.reason, "session_unconfirmed");
      assert.equal(await launchCount(fixtureDirectory), 0);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "unknown";
      const failed = await ops.runImplement(baseRequest(repo));
      assert.equal(failed.ok, false);
      assert.equal(await launchCount(fixtureDirectory), 1);

      const retried = await ops.runImplement(baseRequest(repo));
      assert.equal(retried.ok, false);
      assert.equal(await launchCount(fixtureDirectory), 1);

      const forced = await ops.runImplement(baseRequest(repo, { retry: true }));
      assert.equal(forced.ok, false);
      assert.equal(
        forced.reason === "unknown_failure" || forced.reason === "blocked",
        true,
      );
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});

test("does not return success when the checkpoint update fails", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      stateApi.setRunStatePersistForTest({
        writeFile: (handle, contents) => {
          if (contents.includes('"currentStage": "implemented"')) {
            throw new Error("checkpoint-failed");
          }
          return handle.writeFile(contents, "utf8");
        },
        rename,
      });
      try {
        const implemented = await ops.runImplement(baseRequest(repo));
        assert.equal(implemented.ok, false);
        assert.equal(implemented.reason, "persist_failed");
      } finally {
        stateApi.setRunStatePersistForTest(null);
      }
    });
  });
});

test("blocks operations when workspace identity no longer matches the run", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      git(repo.root, ["checkout", "-b", "other"]);
      const mismatched = await ops.runImplement(baseRequest(repo));
      assert.equal(mismatched.ok, false);
      assert.equal(mismatched.reason, "identity_mismatch");
      assert.equal(await launchCount(fixtureDirectory), 0);
    });
  });
});

test("ignores a cache verdict that keeps a valid hash and action id", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      assert.equal(
        (
          await ops.runVerify(
            baseRequest(repo, {
              commands: [{ executable: process.execPath, args: [verifyWork] }],
            }),
          )
        ).ok,
        true,
      );
      const candidateSha = await commitCandidate(repo, ops);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-changes";
      const reviewed = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(reviewed.verdict, "CHANGES_REQUESTED");
      const loaded = await stateApi.loadRun(runRef(repo));
      await writeFile(
        join(runDirectory(repo), "review-result.json"),
        `${JSON.stringify({
          actionId: loaded.state.pendingAction.actionId,
          evidenceHash: loaded.state.pendingAction.outcome.hash,
          auditHash: loaded.state.pendingAction.outcome.hash,
          verdict: "PASS",
          ok: true,
        }, null, 2)}\n`,
      );
      const launches = await launchCount(fixtureDirectory);
      const replayed = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(replayed.verdict, "CHANGES_REQUESTED");
      assert.equal(replayed.ok, false);
      assert.equal(replayed.reused, true);
      assert.equal(await launchCount(fixtureDirectory), launches);
    });
  });
});

test("review replay still requires current verification evidence", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      assert.equal(
        (
          await ops.runVerify(
            baseRequest(repo, {
              commands: [{ executable: process.execPath, args: [verifyWork] }],
            }),
          )
        ).ok,
        true,
      );
      const candidateSha = await commitCandidate(repo, ops);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
      const reviewed = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(reviewed.ok, true);
      const cleared = await stateApi.updateRun({
        ...runRef(repo),
        patch: { testEvidence: null },
      });
      assert.equal(cleared.ok, true);
      const replayed = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(replayed.ok, false);
      assert.equal(replayed.reason, "verification_required");
    });
  });
});

test("git replay returns the original action candidate", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      assert.equal(
        (
          await ops.runVerify(
            baseRequest(repo, {
              commands: [{ executable: process.execPath, args: [verifyWork] }],
            }),
          )
        ).ok,
        true,
      );
      const staged = await ops.runGitOperation(
        baseRequest(repo, {
          kind: "git_stage",
          files: ["work.txt"],
          authorization: authorization(repo),
          expectedHead: repo.baseSha,
        }),
      );
      assert.equal(staged.ok, true);
      const verified = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      const first = await ops.runGitOperation(
        baseRequest(repo, {
          kind: "git_commit",
          actionId: "git_commit-1",
          message: "candidate",
          evidence: verified.evidence,
          authorization: authorization(repo),
          expectedHead: repo.baseSha,
        }),
      );
      assert.equal(first.ok, true);
      await writeFile(join(repo.root, "review-fix.txt"), "fixed\n");
      const secondVerified = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(secondVerified.ok, true);
      const second = await ops.runGitOperation(
        baseRequest(repo, {
          kind: "git_stage",
          files: ["review-fix.txt"],
          authorization: authorization(repo, {
            allowedFiles: ["work.txt", "review-fix.txt"],
            baseSha: first.candidateSha,
          }),
          expectedHead: first.candidateSha,
        }),
      );
      assert.equal(second.ok, true);
      const secondCommitVerify = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      const committed = await ops.runGitOperation(
        baseRequest(repo, {
          kind: "git_commit",
          message: "review-fix",
          evidence: secondCommitVerify.evidence,
          authorization: authorization(repo, { baseSha: first.candidateSha }),
          expectedHead: first.candidateSha,
        }),
      );
      assert.equal(committed.ok, true);
      assert.notEqual(committed.candidateSha, first.candidateSha);
      const replayed = await ops.runGitOperation(
        baseRequest(repo, {
          kind: "git_commit",
          actionId: "git_commit-1",
          message: "candidate",
          authorization: authorization(repo),
          expectedHead: committed.candidateSha,
        }),
      );
      assert.equal(replayed.ok, true);
      assert.equal(replayed.reused, true);
      assert.equal(replayed.candidateSha, first.candidateSha);
    });
  });
});

test("recovery waits for the audit retry time before a new agent call", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "quota-long";
      const failed = await ops.runImplement(baseRequest(repo));
      assert.equal(failed.ok, false);
      assert.equal(await launchCount(fixtureDirectory), 1);
      const loaded = await stateApi.loadRun(runRef(repo));
      await stateApi.updateRun({
        ...runRef(repo),
        patch: { failureReason: "network", resumeAt: null, status: "blocked" },
      });
      const blocked = await ops.runImplement(baseRequest(repo, { retry: true }));
      assert.equal(blocked.ok, false);
      assert.equal(
        blocked.reason === "resume_wait" ||
          blocked.reason === "long_wait" ||
          blocked.reason === "quota_exhausted",
        true,
      );
      assert.equal(await launchCount(fixtureDirectory), 1);
      assert.equal(typeof loaded.state.pendingAction.logRef, "string");
    });
  });
});

test("session confirmation uses the verified audit role identity", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      await writeFile(
        join(runDirectory(repo), "role-sessions.json"),
        `${JSON.stringify({
          roles: {
            implementer: {
              role: "implementer",
              provider: "codex",
              model: "fixture-model",
              sessionId: "forged-session",
              actionId: "implement-1",
              auditHash: "a".repeat(64),
              outcome: "completed",
            },
          },
        }, null, 2)}\n`,
      );
      const failed = await ops.runVerify(
        baseRequest(repo, {
          commands: [{ executable: process.execPath, args: [verifyWork] }],
        }),
      );
      assert.equal(failed.ok, true);
      const candidateSha = await commitCandidate(repo, ops);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-changes";
      assert.equal(
        (
          await ops.runReview(
            baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
          )
        ).verdict,
        "CHANGES_REQUESTED",
      );
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-success";
      const fixed = await ops.runFix(baseRequest(repo, { source: "review" }));
      assert.equal(fixed.ok, true);
      const launch = await lastLaunch(fixtureDirectory);
      assert.equal(launch.argv.includes("codex-implementer-session"), true);
      assert.equal(launch.argv.includes("forged-session"), false);
    });
  });
});

test("fix replay does not reuse the previous round result", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      assert.equal(
        (
          await ops.runVerify(
            baseRequest(repo, {
              commands: [{ executable: process.execPath, args: [verifyWork] }],
            }),
          )
        ).ok,
        false,
      );
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-success";
      assert.equal((await ops.runFix(baseRequest(repo, { source: "verification" }))).ok, true);
      assert.equal(
        (
          await ops.runVerify(
            baseRequest(repo, {
              commands: [{ executable: process.execPath, args: [verifyWork] }],
            }),
          )
        ).ok,
        true,
      );
      const candidateSha = await commitCandidate(repo, ops);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-changes";
      assert.equal(
        (
          await ops.runReview(
            baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
          )
        ).verdict,
        "CHANGES_REQUESTED",
      );
      const launches = await launchCount(fixtureDirectory);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-success";
      const fixed = await ops.runFix(baseRequest(repo, { source: "review" }));
      assert.equal(fixed.ok, true);
      assert.equal(fixed.reused === true, false);
      assert.equal(await launchCount(fixtureDirectory), launches + 1);
      assert.equal(await readFile(join(repo.root, "review-fix.txt"), "utf8"), "fixed\n");
    });
  });
});

test("review rejects a later failed verification and a mismatched candidate tree", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      const candidateSha = await commitCandidate(repo, ops);
      const launches = await launchCount(fixtureDirectory);

      const failed = await ops.runVerify(
        baseRequest(repo, {
          commands: [
            {
              executable: process.execPath,
              args: ["-e", "process.exit(1)"],
            },
          ],
        }),
      );
      assert.equal(failed.ok, false);
      const loaded = await stateApi.loadRun(runRef(repo));
      assert.equal(loaded.state.testEvidence, null);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
      const stale = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(stale.ok, false);
      assert.equal(stale.reason, "verification_required");
      assert.equal(await launchCount(fixtureDirectory), launches);
    });
  });

  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      const candidateSha = await commitCandidate(repo, ops);
      const launches = await launchCount(fixtureDirectory);
      await writeFile(join(repo.root, "review-fix.txt"), "tree\n");
      git(repo.root, ["add", "--", "review-fix.txt"]);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
      const mismatched = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(mismatched.ok, false);
      assert.equal(mismatched.reason, "verification_required");
      assert.equal(await launchCount(fixtureDirectory), launches);
    });
  });
});

test("implement replay rejects a fingerprint that is not bound to the checkpoint", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      await writeFile(join(repo.root, "work.txt"), "changed\n");
      const fingerprint = await gitApi.fingerprintWorkspace(
        repo.root,
        new AbortController().signal,
      );
      const sidecar = join(runDirectory(repo), "implement-implement-1.json");
      const record = JSON.parse(await readFile(sidecar, "utf8"));
      record.fingerprint = fingerprint.fingerprint;
      await writeFile(sidecar, `${JSON.stringify(record, null, 2)}\n`);
      const launches = await launchCount(fixtureDirectory);
      const replayed = await ops.runImplement(baseRequest(repo));
      assert.equal(replayed.ok, false);
      assert.equal(replayed.reason, "blocked");
      assert.equal(await launchCount(fixtureDirectory), launches);
    });
  });
});

test("review replay is not a formal pass until the checkpoint update finishes", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-pass-tests";
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      const candidateSha = await commitCandidate(repo, ops);
      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
      stateApi.setRunStatePersistForTest({
        writeFile: (handle, contents) => {
          if (contents.includes('"currentStage": "reviewed"')) {
            throw new Error("checkpoint-failed");
          }
          return handle.writeFile(contents, "utf8");
        },
        rename,
      });
      try {
        const reviewed = await ops.runReview(
          baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
        );
        assert.equal(reviewed.ok, false);
        assert.equal(reviewed.reason, "persist_failed");
      } finally {
        stateApi.setRunStatePersistForTest(null);
      }
      const launches = await launchCount(fixtureDirectory);
      const replayed = await ops.runReview(
        baseRequest(repo, { candidateSha, baseSha: repo.baseSha }),
      );
      assert.equal(replayed.ok, false);
      assert.notEqual(replayed.verdict, "PASS");
      assert.equal(replayed.reason, "blocked");
      assert.equal(replayed.detail, "checkpoint_incomplete");
      assert.equal(await launchCount(fixtureDirectory), launches);
    });
  });
});

test("fix replay binds to the source failure action and evidence hash", async () => {
  await withRepo(async (repo) => {
    await withRuntime(async ({ fixtureDirectory, ops }) => {
      await initializeFixtureRun(repo);
      assert.equal((await ops.runImplement(baseRequest(repo))).ok, true);
      assert.equal(
        (
          await ops.runVerify(
            baseRequest(repo, {
              commands: [{ executable: process.execPath, args: [verifyWork] }],
            }),
          )
        ).ok,
        false,
      );
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-success";
      assert.equal((await ops.runFix(baseRequest(repo, { source: "verification" }))).ok, true);
      const sidecar = join(runDirectory(repo), "fix-fix-1.json");
      const record = JSON.parse(await readFile(sidecar, "utf8"));
      const loaded = await stateApi.loadRun(runRef(repo));
      const failed = [...loaded.state.history]
        .reverse()
        .find(
          (event) =>
            event.event === "outcome" &&
            typeof event.actionId === "string" &&
            event.actionId.startsWith("verify-") &&
            event.outcome?.result !== "completed",
        );
      assert.equal(record.sourceActionId, failed.actionId);
      assert.equal(record.sourceEvidenceHash, failed.outcome.hash);

      const checkpoint = loaded.state.history.find(
        (event) =>
          event.event === "outcome" && event.actionId === "opcheck-fix-1",
      );
      assert.equal(typeof checkpoint.outcome.hash, "string");

      const launches = await launchCount(fixtureDirectory);
      const reused = await ops.runFix(baseRequest(repo, { source: "verification" }));
      assert.equal(reused.ok, true);
      assert.equal(reused.reused, true);
      assert.equal(await launchCount(fixtureDirectory), launches);

      record.sourceActionId = "verify-0";
      record.sourceEvidenceHash = "b".repeat(64);
      await writeFile(sidecar, `${JSON.stringify(record, null, 2)}\n`);
      const replayed = await ops.runFix(baseRequest(repo, { source: "verification" }));
      assert.equal(replayed.ok, false);
      assert.equal(replayed.reason, "blocked");
      assert.equal(await launchCount(fixtureDirectory), launches);
    });
  });
});
