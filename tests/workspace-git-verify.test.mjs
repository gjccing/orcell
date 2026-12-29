import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const gitApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/git-workspace.mjs")).href
);
const lockApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/workspace-lock.mjs")).href
);
const verifyApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/verify.mjs")).href
);
const writeApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/git-write.mjs")).href
);
const planApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/plan.mjs")).href
);
const stateApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/run-state.mjs")).href
);

const holdLockPath = join(process.cwd(), "tests/fixtures/hold-workspace-lock.mjs");
const verifyOk = join(process.cwd(), "tests/fixtures/verify-ok.mjs");
const verifyFail = join(process.cwd(), "tests/fixtures/verify-fail.mjs");
const verifyHang = join(process.cwd(), "tests/fixtures/verify-hang.mjs");

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  }).trim();
}

async function createFixtureRepo() {
  const root = await mkdtemp(join(tmpdir(), "orcell-git-ws-"));
  const remote = await mkdtemp(join(tmpdir(), "orcell-git-remote-"));
  git(remote, ["init", "--bare"]);
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.name", "Fixture"]);
  git(root, ["config", "user.email", "fixture@example.test"]);
  await writeFile(join(root, "readme.txt"), "base\n");
  await writeFile(join(root, ".gitignore"), ".workflow/\n");
  git(root, ["add", "--", "readme.txt", ".gitignore"]);
  git(root, ["commit", "-m", "base"]);
  git(root, ["remote", "add", "origin", remote]);
  git(root, ["push", "origin", "main"]);
  const baseSha = git(root, ["rev-parse", "HEAD"]);
  return { root, remote, baseSha };
}

function authorization(repo, extras = {}) {
  return {
    granted: true,
    workspace: repo.canonicalRoot,
    branch: "main",
    baseSha: repo.baseSha,
    allowedFiles: extras.allowedFiles ?? ["work.txt"],
    remote: "origin",
    remoteBranch: "main",
    operations: ["stage", "commit", "push"],
    ...extras,
  };
}

async function withRepo(run) {
  const repo = await createFixtureRepo();
  const identity = await gitApi.resolveWorkspaceIdentity(
    repo.root,
    new AbortController().signal,
  );
  try {
    await run({ ...repo, ...identity });
  } finally {
    await rm(repo.root, { recursive: true, force: true });
    await rm(repo.remote, { recursive: true, force: true });
  }
}

test("competes for one workspace lock across runs and state roots", async () => {
  await withRepo(async (repo) => {
    const child = spawn(
      process.execPath,
      [holdLockPath, repo.root, "plan-a", "run-a"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const token = await new Promise((resolve, reject) => {
      child.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
      child.once("exit", (code) => reject(new Error(`lock holder exited ${code}`)));
    });
    assert.equal(token.length > 0, true);

    const otherRoot = await mkdtemp(join(tmpdir(), "orcell-other-state-"));
    const contested = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-b",
      runId: "run-b",
    });
    assert.equal(contested.ok, false);
    assert.equal(contested.reason, "lock_held");

    const alias = join(repo.root, "..", `alias-${Date.now()}`);
    await symlink(repo.root, alias);
    const aliased = await lockApi.acquireWorkspaceLock({
      cwd: alias,
      planId: "plan-c",
      runId: "run-c",
    });
    assert.equal(aliased.reason, "lock_held");

    const stolen = await lockApi.releaseWorkspaceLock({
      cwd: repo.root,
      ownerToken: "not-the-owner",
    });
    assert.equal(stolen.reason, "not_owner");

    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    const stillHeld = await lockApi.readWorkspaceLock({ cwd: repo.root });
    assert.equal(stillHeld.ok, true);

    await writeFile(stillHeld.lockPath, "{bad");
    const corrupt = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-d",
      runId: "run-d",
    });
    assert.equal(corrupt.reason, "lock_unreadable");
    assert.equal(await readFile(stillHeld.lockPath, "utf8"), "{bad");

    await rm(alias, { force: true });
    await rm(otherRoot, { recursive: true, force: true });
  });
});

test("releases a held lock and cleans up after cancellation", async () => {
  await withRepo(async (repo) => {
    const acquired = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-a",
      runId: "run-a",
    });
    assert.equal(acquired.ok, true);
    await acquired.release();
    const missing = await lockApi.readWorkspaceLock({ cwd: repo.root });
    assert.equal(missing.reason, "missing");

    const controller = new AbortController();
    const held = await lockApi.acquireWorkspaceLock(
      { cwd: repo.root, planId: "plan-a", runId: "run-b" },
      controller.signal,
    );
    assert.equal(held.ok, true);
    controller.abort("stop");
    const deadline = Date.now() + 1_000;
    let afterAbort = await lockApi.readWorkspaceLock({ cwd: repo.root });
    while (afterAbort.reason !== "missing" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      afterAbort = await lockApi.readWorkspaceLock({ cwd: repo.root });
    }
    assert.equal(afterAbort.reason, "missing");
  });
});

test("inspects detached HEAD, branch mismatch, dirty files and special names", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const clean = await gitApi.assertInitialBaseline(
      {
        cwd: repo.root,
        branch: "main",
        baseSha: repo.baseSha,
        remote: "origin",
        remoteBranch: "main",
        remoteSha: repo.baseSha,
      },
      signal,
    );
    assert.equal(clean.ok, true);

    await writeFile(join(repo.root, "file with space.txt"), "space\n");
    await writeFile(join(repo.root, "文件.txt"), "unicode\n");
    git(repo.root, ["add", "--", "file with space.txt"]);
    await writeFile(join(repo.root, "readme.txt"), "changed\n");
    const dirty = await gitApi.inspectGit({ cwd: repo.root, remote: "origin" }, signal);
    assert.equal(dirty.staged.includes("file with space.txt"), true);
    assert.equal(dirty.unstaged.includes("readme.txt"), true);
    assert.equal(dirty.untracked.includes("文件.txt"), true);
    const dirtyBaseline = await gitApi.assertInitialBaseline(
      {
        cwd: repo.root,
        branch: "main",
        baseSha: repo.baseSha,
        remote: "origin",
      },
      signal,
    );
    assert.equal(dirtyBaseline.reason, "dirty_workspace");

    git(repo.root, ["checkout", "--detach", "HEAD"]);
    const detached = await gitApi.assertInitialBaseline(
      {
        cwd: repo.root,
        branch: "main",
        baseSha: repo.baseSha,
      },
      signal,
    );
    assert.equal(detached.reason, "detached_head");

    git(repo.root, ["checkout", "main"]);
    git(repo.root, ["checkout", "-b", "other"]);
    const mismatch = await gitApi.assertInitialBaseline(
      {
        cwd: repo.root,
        branch: "main",
        baseSha: repo.baseSha,
      },
      signal,
    );
    assert.equal(mismatch.reason, "branch_mismatch");
  });
});

test("runs verification success, failure and cancellation with local logs", async () => {
  await withRepo(async (repo) => {
    const logDirectory = join(repo.root, ".workflow", "verify");
    const passed = await verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory,
        commands: [{ executable: process.execPath, args: [verifyOk] }],
      },
      new AbortController().signal,
    );
    assert.equal(passed.ok, true);
    assert.equal(passed.results[0].status, "passed");
    assert.equal(passed.results[0].exitCode, 0);
    assert.equal((await readFile(passed.results[0].stdoutRef, "utf8")).includes("verify-ok"), true);

    const failed = await verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory: join(repo.root, ".workflow", "verify-fail"),
        commands: [
          { executable: process.execPath, args: [verifyFail] },
          { executable: process.execPath, args: [verifyOk] },
        ],
      },
      new AbortController().signal,
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.results.length, 1);
    assert.equal(failed.results[0].status, "failed");
    assert.equal(failed.results[0].exitCode, 2);

    const controller = new AbortController();
    const hanging = verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory: join(repo.root, ".workflow", "verify-hang"),
        commands: [{ executable: process.execPath, args: [verifyHang] }],
      },
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort("stop-verify");
    const cancelled = await hanging;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.reason, "cancelled");
    assert.equal(cancelled.results[0].status, "cancelled");
  });
});

test("rejects unauthorized git writes and mismatched evidence", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    await writeFile(join(repo.root, "work.txt"), "work\n");
    const denied = await gitApi.stageAuthorizedFiles(
      {
        cwd: repo.root,
        files: ["work.txt"],
        authorization: { granted: false },
      },
      signal,
    );
    assert.equal(denied.reason, "unauthorized");

    const staged = await gitApi.stageAuthorizedFiles(
      {
        cwd: repo.root,
        files: ["work.txt"],
        authorization: authorization(repo),
      },
      signal,
    );
    assert.equal(staged.ok, true);

    const badEvidence = await gitApi.commitAuthorized(
      {
        cwd: repo.root,
        message: "candidate",
        authorization: authorization(repo),
        evidence: {
          passed: true,
          failed: 0,
          headSha: "0".repeat(40),
          files: ["work.txt"],
        },
      },
      signal,
    );
    assert.equal(badEvidence.reason, "evidence_mismatch");
    assert.equal(git(repo.root, ["rev-parse", "HEAD"]), repo.baseSha);
  });
});

test("commits, pushes and reconciles an interrupted write", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const plan = planApi.parsePlan(`# Fixture

## Manifest

\`\`\`json
{
  "planId": "fixture-plan",
  "phases": [
    {
      "phaseId": "fixture.1",
      "goal": "Commit a fixture.",
      "scope": "Fixture repo only.",
      "constraints": "No real repository mutation.",
      "acceptance": ["The candidate is pushed."]
    }
  ]
}
\`\`\`
`);
    const stateRoot = join(repo.root, ".workflow", "development");
    await stateApi.initializeRun({
      stateRoot,
      planId: plan.plan.planId,
      runId: "run-git",
      plan: plan.plan,
      planHash: plan.hash,
      workspace: repo.canonicalRoot,
      branch: "main",
    });
    const state = {
      stateRoot,
      planId: plan.plan.planId,
      runId: "run-git",
      planHash: plan.hash,
    };

    await writeFile(join(repo.root, "work.txt"), "work\n");
    const staged = await writeApi.runAuthorizedGitWrite(
      {
        cwd: repo.root,
        kind: "git_stage",
        actionId: "stage-1",
        files: ["work.txt"],
        authorization: authorization(repo),
        state,
      },
      signal,
    );
    assert.equal(staged.ok, true);

    const committed = await writeApi.runAuthorizedGitWrite(
      {
        cwd: repo.root,
        kind: "git_commit",
        actionId: "commit-1",
        message: "candidate",
        authorization: authorization(repo),
        evidence: {
          passed: true,
          failed: 0,
          headSha: repo.baseSha,
          files: ["work.txt"],
        },
        state,
      },
      signal,
    );
    assert.equal(committed.ok, true);
    const candidateSha = committed.candidateSha;
    assert.notEqual(candidateSha, repo.baseSha);

    const pushed = await writeApi.runAuthorizedGitWrite(
      {
        cwd: repo.root,
        kind: "git_push",
        actionId: "push-1",
        candidateSha,
        authorization: authorization(repo),
        previousRemoteSha: repo.baseSha,
        state,
      },
      signal,
    );
    assert.equal(pushed.ok, true);
    assert.equal(pushed.remoteSha, candidateSha);

    await writeFile(join(repo.root, "work.txt"), "work-2\n");
    await writeApi.runAuthorizedGitWrite(
      {
        cwd: repo.root,
        kind: "git_stage",
        actionId: "stage-2",
        files: ["work.txt"],
        authorization: authorization(repo, { baseSha: candidateSha }),
        allowCandidateHead: true,
        state,
      },
      signal,
    );
    const second = await writeApi.runAuthorizedGitWrite(
      {
        cwd: repo.root,
        kind: "git_commit",
        actionId: "commit-2",
        message: "candidate-2",
        authorization: authorization(repo, { baseSha: candidateSha }),
        allowCandidateHead: true,
        evidence: {
          passed: true,
          failed: 0,
          headSha: candidateSha,
          files: ["work.txt"],
        },
        state,
      },
      signal,
    );
    assert.equal(second.ok, true);
    await stateApi.saveIntent({
      ...state,
      intent: { actionId: "push-2", kind: "git_push" },
    });
    git(repo.root, ["push", "origin", `${second.candidateSha}:refs/heads/main`]);
    const interrupted = await writeApi.reconcilePendingGitWrite(
      {
        cwd: repo.root,
        authorization: authorization(repo, { baseSha: candidateSha }),
        candidateSha: second.candidateSha,
        previousRemoteSha: candidateSha,
        state,
      },
      signal,
    );
    assert.equal(interrupted.status, "completed_unrecorded");
    const remoteSha = git(repo.remote, ["rev-parse", "refs/heads/main"]);
    assert.equal(remoteSha, second.candidateSha);
  });
});
