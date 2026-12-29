import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
      process.env.ORCELL_CODEX_FIXTURE_MODE = "implement-illegal";
      const illegal = await ops.runImplement(baseRequest(repo));
      assert.equal(illegal.ok, false);
      assert.equal(illegal.reason, "invalid_structured_output");
      assert.equal(await launchCount(fixtureDirectory), 1);
    });
  });
});
