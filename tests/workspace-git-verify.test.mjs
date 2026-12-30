import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { rm as removeRunFile } from "./fixtures/run-files.mjs";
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
const processApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/process.mjs")).href
);

const holdLockPath = join(process.cwd(), "tests/fixtures/hold-workspace-lock.mjs");
const verifyOk = join(process.cwd(), "tests/fixtures/verify-ok.mjs");
const verifyFail = join(process.cwd(), "tests/fixtures/verify-fail.mjs");
const verifyHang = join(process.cwd(), "tests/fixtures/verify-hang.mjs");
const verifyIgnoreTerm = join(
  process.cwd(),
  "tests/fixtures/verify-ignore-term.mjs",
);
const verifyLoud = join(process.cwd(), "tests/fixtures/verify-loud.mjs");
const verifyMutate = join(process.cwd(), "tests/fixtures/verify-mutate.mjs");
const verifyDescendant = join(
  process.cwd(),
  "tests/fixtures/verify-descendant.mjs",
);
const verifyParentExit = join(
  process.cwd(),
  "tests/fixtures/verify-parent-exit.mjs",
);

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  }).trim();
}

async function createFixtureRepo() {
  const root = await mkdtemp(join(tmpdir(), "orcell-git-ws-"));
  const remote = await mkdtemp(join(tmpdir(), "orcell-git-remote-"));
  git(remote, ["init", "--bare", "-b", "main"]);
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
    baseSha: extras.baseSha ?? repo.baseSha,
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

async function withLock(repo, run) {
  const acquired = await lockApi.acquireWorkspaceLock({
    cwd: repo.root,
    planId: "fixture-plan",
    runId: "run-git",
  });
  assert.equal(acquired.ok, true);
  try {
    await run(acquired);
  } finally {
    await acquired.release();
  }
}

async function currentEvidence(repo, logRef = "fixture-log") {
  const inspection = await gitApi.inspectGit(
    { cwd: repo.root, remote: "origin", remoteBranch: "main" },
    new AbortController().signal,
  );
  return {
    passed: true,
    failed: 0,
    workspace: inspection.canonicalRoot,
    branch: inspection.branch,
    headSha: inspection.headSha,
    contentFingerprint: inspection.contentFingerprint,
    indexTree: inspection.indexTree,
    logRefs: [logRef],
  };
}

async function verifiedEvidence(repo) {
  const verified = await verifyApi.runVerification(
    {
      cwd: repo.root,
      logDirectory: join(repo.root, ".workflow", `verify-${Date.now()}`),
      commands: [{ executable: process.execPath, args: [verifyOk] }],
    },
    new AbortController().signal,
  );
  assert.equal(verified.ok, true);
  return verified.evidence;
}

async function persistCandidate(state, actionId, repo, committed, evidence) {
  return writeApi.persistCommitRecords(state, actionId, {
    evidence,
    candidateSha: committed.candidateSha,
    parent: committed.parent,
    tree: committed.tree,
  });
}

async function sealedIntent(state, actionId, kind, extras) {
  const inspection = extras.inspection;
  return gitApi.sealGitEvidence({
    kind: "git_intent",
    actionId,
    operation: kind,
    planId: state.planId,
    runId: state.runId,
    workspace: inspection.canonicalRoot,
    branch: inspection.branch,
    expectedHead: extras.expectedHead ?? inspection.headSha,
    remote: "origin",
    remoteBranch: "main",
    expectedRemoteSha: extras.expectedRemoteSha ?? inspection.remoteSha,
    contentFingerprint: inspection.contentFingerprint,
    expectedTree: inspection.indexTree,
    staged: inspection.staged,
    unstaged: inspection.unstaged,
    untracked: inspection.untracked,
    files: extras.files ?? [],
    fileHashes: extras.fileHashes ?? {},
    candidateSha: extras.candidateSha ?? null,
    evidenceRef: extras.evidenceRef ?? "verify-x",
    expectedResult: extras.expectedResult ?? "committed",
  });
}

function writeRequest(repo, lock, extras) {
  const { authorization: extraAuth, expectedHead, ...rest } = extras;
  return {
    cwd: repo.root,
    lockOwnerToken: lock.lock.ownerToken,
    planId: rest.state?.planId ?? lock.lock.planId,
    runId: rest.state?.runId ?? lock.lock.runId,
    expectedHead: expectedHead ?? repo.baseSha,
    ...rest,
    authorization: authorization(repo, extraAuth ?? {}),
  };
}

async function initializeFixtureRun(repo) {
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
  return {
    stateRoot,
    planId: plan.plan.planId,
    runId: "run-git",
    planHash: plan.hash,
  };
}

async function waitForVerificationLog(logDirectory) {
  const { readdir } = await import("node:fs/promises");
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      const ids = await readdir(logDirectory);
      if (ids[0] !== undefined) {
        const text = await readFile(join(logDirectory, ids[0], "1.stdout.log"), "utf8");
        if (text.length > 0) {
          return;
        }
      }
    } catch {
      // Wait until the verification command writes its first log bytes.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("verification log did not start");
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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

test("keeps the lock after abort until children stop and releases idempotently", async () => {
  await withRepo(async (repo) => {
    const acquired = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-a",
      runId: "run-a",
    });
    assert.equal(acquired.ok, true);
    const first = await acquired.release();
    assert.equal(first.ok, true);
    const second = await acquired.release();
    assert.equal(second.ok, true);
    const missing = await lockApi.readWorkspaceLock({ cwd: repo.root });
    assert.equal(missing.reason, "missing");

    const later = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-b",
      runId: "run-b",
    });
    assert.equal(later.ok, true);
    const stale = await acquired.release();
    assert.equal(stale.ok, true);
    const stillLater = await lockApi.readWorkspaceLock({ cwd: repo.root });
    assert.equal(stillLater.ok, true);
    assert.equal(stillLater.lock.ownerToken, later.lock.ownerToken);
    await later.release();

    const controller = new AbortController();
    const held = await lockApi.acquireWorkspaceLock(
      { cwd: repo.root, planId: "plan-a", runId: "run-c" },
      controller.signal,
    );
    assert.equal(held.ok, true);
    const hanging = verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory: join(repo.root, ".workflow", "verify-lock"),
        commands: [{ executable: process.execPath, args: [verifyIgnoreTerm] }],
      },
      controller.signal,
    );
    await waitForVerificationLog(join(repo.root, ".workflow", "verify-lock"));
    controller.abort("stop");
    const blockedRelease = await held.release();
    assert.equal(blockedRelease.ok, false);
    assert.equal(blockedRelease.reason, "children_running");
    const duringAbort = await lockApi.readWorkspaceLock({ cwd: repo.root });
    assert.equal(duringAbort.ok, true);
    const cancelled = await hanging;
    assert.equal(cancelled.reason, "cancelled");
    const released = await held.release();
    assert.equal(released.ok, true);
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
    const firstFingerprint = dirty.contentFingerprint;
    await writeFile(join(repo.root, "文件.txt"), "unicode-changed\n");
    const changed = await gitApi.inspectGit({ cwd: repo.root, remote: "origin" }, signal);
    assert.notEqual(changed.contentFingerprint, firstFingerprint);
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

test("treats a failed remote query as unavailable", async () => {
  await withRepo(async (repo) => {
    git(repo.root, ["remote", "set-url", "origin", join(repo.root, "missing-remote")]);
    const inspection = await gitApi.inspectGit(
      { cwd: repo.root, remote: "origin", remoteBranch: "main" },
      new AbortController().signal,
    );
    assert.equal(inspection.remoteQuery, "failed");
    assert.equal(inspection.reason, "remote_unavailable");
    const baseline = await gitApi.assertInitialBaseline(
      {
        cwd: repo.root,
        branch: "main",
        baseSha: repo.baseSha,
        remote: "origin",
        remoteBranch: "main",
      },
      new AbortController().signal,
    );
    assert.equal(baseline.reason, "remote_unavailable");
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
    assert.equal(passed.evidence.contentFingerprint.length, 64);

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
    await waitForVerificationLog(join(repo.root, ".workflow", "verify-hang"));
    controller.abort("stop-verify");
    const cancelled = await hanging;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.reason, "cancelled");
    assert.equal(cancelled.results[0].status, "cancelled");
  });
});

test("does not overwrite verification logs and bounds stored output", async () => {
  await withRepo(async (repo) => {
    const logDirectory = join(repo.root, ".workflow", "verify-logs");
    const first = await verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory,
        commands: [{ executable: process.execPath, args: [verifyOk] }],
      },
      new AbortController().signal,
    );
    const firstLog = await readFile(first.results[0].stdoutRef, "utf8");
    const second = await verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory,
        commands: [{ executable: process.execPath, args: [verifyOk] }],
      },
      new AbortController().signal,
    );
    assert.notEqual(first.logId, second.logId);
    assert.equal(await readFile(first.results[0].stdoutRef, "utf8"), firstLog);

    const loud = await verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory: join(repo.root, ".workflow", "verify-loud"),
        commands: [{ executable: process.execPath, args: [verifyLoud] }],
      },
      new AbortController().signal,
    );
    assert.equal(loud.ok, false);
    assert.equal(loud.reason, "truncated");
    const stored = await stat(loud.results[0].stdoutRef);
    assert.equal(stored.size <= processApi.OUTPUT_LIMIT_BYTES, true);
    assert.equal(loud.results[0].truncated, true);
  });
});

test("rejects verification when candidate content changes during the run", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo.root, "work.txt"), "before\n");
    const mutated = await verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory: join(repo.root, ".workflow", "verify-mutate"),
        commands: [{ executable: process.execPath, args: [verifyMutate] }],
      },
      new AbortController().signal,
    );
    assert.equal(mutated.ok, false);
    assert.equal(mutated.reason, "content_changed");
  });
});

test("cleans verification descendants after cancellation", async () => {
  await withRepo(async (repo) => {
    const controller = new AbortController();
    const running = verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory: join(repo.root, ".workflow", "verify-descendant"),
        commands: [{ executable: process.execPath, args: [verifyDescendant] }],
      },
      controller.signal,
    );
    let descendantPid = null;
    const deadline = Date.now() + 2_000;
    while (descendantPid === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      try {
        const logs = await readFile(
          join(repo.root, ".workflow", "verify-descendant"),
          "utf8",
        ).catch(() => "");
        void logs;
      } catch {
        // The log directory is created after the command starts.
      }
      const { readdir } = await import("node:fs/promises");
      const root = join(repo.root, ".workflow", "verify-descendant");
      try {
        const ids = await readdir(root);
        if (ids[0] !== undefined) {
          const text = await readFile(join(root, ids[0], "1.stdout.log"), "utf8");
          const pid = Number(text.trim());
          if (Number.isInteger(pid) && pid > 0) {
            descendantPid = pid;
          }
        }
      } catch {
        // Wait until the descendant writes its PID.
      }
    }
    assert.equal(descendantPid !== null, true);
    controller.abort("stop-descendant");
    const cancelled = await running;
    assert.equal(cancelled.reason, "cancelled");
    const stopDeadline = Date.now() + 2_000;
    while (isAlive(descendantPid) && Date.now() < stopDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(isAlive(descendantPid), false);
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

    await withLock(repo, async (lock) => {
      const unlocked = await gitApi.stageAuthorizedFiles(
        {
          cwd: repo.root,
          files: ["work.txt"],
          expectedHead: repo.baseSha,
          authorization: authorization(repo),
        },
        signal,
      );
      assert.equal(unlocked.reason, "lock_required");

      const staged = await gitApi.stageAuthorizedFiles(
        writeRequest(repo, lock, { files: ["work.txt"] }),
        signal,
      );
      assert.equal(staged.ok, true);

      const badEvidence = await gitApi.commitAuthorized(
        writeRequest(repo, lock, {
          message: "candidate",
          evidence: {
            passed: true,
            failed: 0,
            headSha: "0".repeat(40),
            files: ["work.txt"],
          },
        }),
        signal,
      );
      assert.equal(badEvidence.reason, "evidence_mismatch");
      assert.equal(git(repo.root, ["rev-parse", "HEAD"]), repo.baseSha);
    });
  });
});

test("rejects a staged protected .env file before commit", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    await writeFile(join(repo.root, ".env"), "SECRET=1\n");
    git(repo.root, ["add", "--", ".env"]);
    const inspection = await gitApi.inspectGit(
      { cwd: repo.root, remote: "origin", remoteBranch: "main" },
      signal,
    );
    assert.equal(inspection.staged.includes(".env"), true);
    await withLock(repo, async (lock) => {
      const evidence = await currentEvidence(repo);
      const committed = await gitApi.commitAuthorized(
        writeRequest(repo, lock, {
          message: "candidate",
          evidence,
          authorization: { allowedFiles: [".env", "work.txt"] },
        }),
        signal,
      );
      assert.equal(committed.ok, false);
      assert.equal(committed.reason, "unauthorized_path");
      assert.equal(git(repo.root, ["rev-parse", "HEAD"]), repo.baseSha);
    });
  });
});

test("rejects pathspec magic, extra staged files and changed content before commit", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await writeFile(join(repo.root, "other.txt"), "other\n");
    await withLock(repo, async (lock) => {
      const magic = await gitApi.stageAuthorizedFiles(
        writeRequest(repo, lock, {
          files: [":(glob)*"],
          authorization: { allowedFiles: [":(glob)*", "work.txt"] },
        }),
        signal,
      );
      assert.equal(magic.reason, "unauthorized_path");

      git(repo.root, ["add", "--", "other.txt"]);
      const preexisting = await gitApi.stageAuthorizedFiles(
        writeRequest(repo, lock, { files: ["work.txt"] }),
        signal,
      );
      assert.equal(preexisting.reason, "preexisting_staged");
      git(repo.root, ["reset", "-q", "HEAD", "--", "other.txt"]);

      const staged = await gitApi.stageAuthorizedFiles(
        writeRequest(repo, lock, { files: ["work.txt"] }),
        signal,
      );
      assert.equal(staged.ok, true);
      const evidence = await currentEvidence(repo);
      await writeFile(join(repo.root, "work.txt"), "changed-after-test\n");
      git(repo.root, ["add", "--", "work.txt"]);
      const changed = await gitApi.commitAuthorized(
        writeRequest(repo, lock, {
          message: "candidate",
          evidence,
        }),
        signal,
      );
      assert.equal(changed.reason, "evidence_mismatch");
      assert.equal(git(repo.root, ["rev-parse", "HEAD"]), repo.baseSha);
    });
  });
});

test("stages rename, delete and special filenames with literal paths", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    await writeFile(join(repo.root, "file with space.txt"), "space\n");
    git(repo.root, ["mv", "readme.txt", "renamed.txt"]);
    await writeFile(join(repo.root, "gone.txt"), "gone\n");
    git(repo.root, ["add", "--", "gone.txt"]);
    git(repo.root, ["commit", "-m", "extra"]);
    const head = git(repo.root, ["rev-parse", "HEAD"]);
    await rename(join(repo.root, "renamed.txt"), join(repo.root, "renamed again.txt"));
    await rm(join(repo.root, "gone.txt"));
    await withLock(repo, async (lock) => {
      const staged = await gitApi.stageAuthorizedFiles(
        writeRequest(repo, lock, {
          expectedHead: head,
          files: [
            "file with space.txt",
            "renamed.txt",
            "renamed again.txt",
            "gone.txt",
          ],
          authorization: {
            baseSha: head,
            allowedFiles: [
              "file with space.txt",
              "renamed.txt",
              "renamed again.txt",
              "gone.txt",
            ],
          },
        }),
        signal,
      );
      assert.equal(staged.ok, true);
      assert.equal(staged.inspection.staged.includes("file with space.txt"), true);
      assert.equal(staged.inspection.staged.includes("gone.txt"), true);
    });
  });
});

test("reads git evidence through a symlinked temp root and rejects an escaped path", async () => {
  const realRoot = await mkdtemp(join(tmpdir(), "orcell-evidence-real-"));
  const aliasParent = await mkdtemp(join(tmpdir(), "orcell-evidence-alias-"));
  const aliasRoot = join(aliasParent, "evidence-root");
  const outside = await mkdtemp(join(tmpdir(), "orcell-evidence-outside-"));
  try {
    await symlink(realRoot, aliasRoot);
    const evidence = gitApi.sealGitEvidence({
      kind: "verification",
      passed: true,
    });
    const aliasPath = join(aliasRoot, "evidence.json");
    await writeFile(join(realRoot, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
    const loaded = await gitApi.readGitEvidence(aliasPath);
    assert.equal(loaded.ok, true, loaded.reason);
    assert.equal(loaded.path, await realpath(aliasPath));
    assert.equal(loaded.evidence.hash, evidence.hash);

    const outsidePath = join(outside, "evidence.json");
    await writeFile(outsidePath, `${JSON.stringify(evidence, null, 2)}\n`);
    const escapedLink = join(aliasRoot, "escaped.json");
    await symlink(outsidePath, escapedLink);
    const escaped = await gitApi.readGitEvidence(escapedLink);
    assert.equal(escaped.ok, false);
    assert.equal(escaped.reason, "unsafe_evidence_path");
  } finally {
    await rm(aliasParent, { recursive: true, force: true });
    await rm(realRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("commits, pushes and reconciles an interrupted write", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      const staged = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_stage",
          actionId: "stage-1",
          files: ["work.txt"],
          state,
        }),
        signal,
      );
      assert.equal(staged.ok, true);

      const evidence = await verifiedEvidence(repo);
      const committed = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_commit",
          actionId: "commit-1",
          message: "candidate",
          evidence,
          state,
        }),
        signal,
      );
      assert.equal(committed.ok, true);
      const candidateSha = committed.candidateSha;
      assert.notEqual(candidateSha, repo.baseSha);
      assert.equal(git(repo.root, ["rev-parse", `${candidateSha}^`]), repo.baseSha);

      const pushed = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_push",
          actionId: "push-1",
          expectedHead: candidateSha,
          candidateSha,
          expectedRemoteSha: repo.baseSha,
          state,
        }),
        signal,
      );
      assert.equal(pushed.ok, true);
      assert.equal(pushed.remoteSha, candidateSha);

      await writeFile(join(repo.root, "work.txt"), "work-2\n");
      const stagedAgain = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_stage",
          actionId: "stage-2",
          expectedHead: candidateSha,
          files: ["work.txt"],
          authorization: { baseSha: candidateSha },
          state,
        }),
        signal,
      );
      assert.equal(stagedAgain.ok, true);
      const second = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_commit",
          actionId: "commit-2",
          expectedHead: candidateSha,
          message: "candidate-2",
          authorization: { baseSha: candidateSha },
          evidence: await verifiedEvidence(repo),
          state,
        }),
        signal,
      );
      assert.equal(second.ok, true);

      const inspection = await gitApi.inspectGit(
        { cwd: repo.root, remote: "origin", remoteBranch: "main" },
        signal,
      );
      const intentEvidence = await sealedIntent(state, "push-2", "git_push", {
        inspection,
        expectedHead: second.candidateSha,
        expectedRemoteSha: candidateSha,
        candidateSha: second.candidateSha,
        evidenceRef: "verify-2",
        expectedResult: "pushed",
      });
      const logRef = join(state.stateRoot, state.planId, state.runId, "intent-push-2.json");
      await mkdir(join(state.stateRoot, state.planId, state.runId), { recursive: true });
      await writeFile(logRef, `${JSON.stringify(intentEvidence, null, 2)}\n`);
      await stateApi.saveIntent({
        ...state,
        intent: { actionId: "push-2", kind: "git_push", logRef },
      });
      git(repo.root, ["push", "origin", `${second.candidateSha}:refs/heads/main`]);
      const interrupted = await writeApi.reconcilePendingGitWrite(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          authorization: authorization(repo, { baseSha: candidateSha }),
          state,
        },
        signal,
      );
      assert.equal(interrupted.status, "completed_unrecorded");
      const remoteSha = git(repo.remote, ["rev-parse", "refs/heads/main"]);
      assert.equal(remoteSha, second.candidateSha);
    });
  });
});

test("does not treat an unrelated commit as the pending result", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      await gitApi.stageAuthorizedFiles(
        writeRequest(repo, lock, { files: ["work.txt"] }),
        signal,
      );
      const inspection = await gitApi.inspectGit(
        { cwd: repo.root, remote: "origin", remoteBranch: "main" },
        signal,
      );
      const logRef = join(state.stateRoot, state.planId, state.runId, "intent-commit-x.json");
      const intentEvidence = await sealedIntent(state, "commit-x", "git_commit", {
        inspection,
        expectedHead: repo.baseSha,
        expectedRemoteSha: repo.baseSha,
        files: ["work.txt"],
        evidenceRef: "verify-x",
        expectedResult: "committed",
      });
      await writeFile(logRef, `${JSON.stringify(intentEvidence, null, 2)}\n`);
      await stateApi.saveIntent({
        ...state,
        intent: { actionId: "commit-x", kind: "git_commit", logRef },
      });
      await writeFile(join(repo.root, "other.txt"), "unrelated\n");
      git(repo.root, ["add", "--", "other.txt", "work.txt"]);
      git(repo.root, ["commit", "-m", "unrelated"]);
      const reconciled = await writeApi.reconcilePendingGitWrite(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          authorization: authorization(repo),
          state,
        },
        signal,
      );
      assert.equal(reconciled.ok, false);
      assert.equal(reconciled.reason, "ambiguous_commit");
    });
  });
});

test("keeps unfinished intent when outcome persistence fails", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      const staged = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_stage",
          actionId: "stage-1",
          files: ["work.txt"],
          state,
        }),
        signal,
      );
      assert.equal(staged.ok, true);

      let writes = 0;
      stateApi.setRunStatePersistForTest({
        writeFile: async (handle, contents) => {
          writes += 1;
          if (writes >= 3) {
            throw new Error("fixture outcome write failure");
          }
          return handle.writeFile(contents, "utf8");
        },
        rename,
      });
      try {
        const committed = await writeApi.runAuthorizedGitWrite(
          writeRequest(repo, lock, {
            kind: "git_commit",
            actionId: "commit-1",
            message: "candidate",
            evidence: await verifiedEvidence(repo),
            state,
          }),
          signal,
        );
        assert.equal(committed.ok, false);
        assert.equal(committed.reason, "outcome_persist_failed");
        assert.equal(committed.unfinishedIntent, true);
        assert.notEqual(git(repo.root, ["rev-parse", "HEAD"]), repo.baseSha);
      } finally {
        stateApi.setRunStatePersistForTest(null);
      }

      const loaded = await stateApi.loadRun(state);
      assert.equal(loaded.unfinishedIntent, true);
      assert.equal(loaded.state.candidateSha, null);
      assert.equal(loaded.state.pendingAction.status, "intent");
      const reconciled = await writeApi.reconcilePendingGitWrite(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          authorization: authorization(repo),
          state,
        },
        signal,
      );
      assert.equal(reconciled.status, "completed_unrecorded");
      const recovered = await stateApi.loadRun(state);
      assert.equal(recovered.unfinishedIntent, false);
      assert.equal(recovered.state.candidateSha, git(repo.root, ["rev-parse", "HEAD"]));
    });
  });
});

test("refuses push when the remote branch changed first", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      const state = await initializeFixtureRun(repo);
      const stagedWrite = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_stage",
          actionId: "stage-remote",
          files: ["work.txt"],
          state,
        }),
        signal,
      );
      assert.equal(stagedWrite.ok, true);
      const committed = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_commit",
          actionId: "commit-remote",
          message: "candidate",
          evidence: await verifiedEvidence(repo),
          state,
        }),
        signal,
      );
      assert.equal(committed.ok, true);

      const other = await mkdtemp(join(tmpdir(), "orcell-git-other-"));
      try {
        git(other, ["clone", "--branch", "main", repo.remote, "."]);
        git(other, ["config", "user.name", "Other"]);
        git(other, ["config", "user.email", "other@example.test"]);
        await writeFile(join(other, "other.txt"), "other\n");
        git(other, ["add", "--", "other.txt"]);
        git(other, ["commit", "-m", "remote-moved"]);
        git(other, ["push", "origin", "main"]);
        const pushed = await gitApi.pushAuthorized(
          writeRequest(repo, lock, {
            expectedHead: committed.candidateSha,
            candidateSha: committed.candidateSha,
            expectedRemoteSha: repo.baseSha,
            state,
          }),
          signal,
        );
        assert.equal(pushed.ok, false);
        assert.equal(pushed.reason, "remote_mismatch");
      } finally {
        await rm(other, { recursive: true, force: true });
      }
    });
  });
});

test("refuses push when caller SHAs match without persisted candidate evidence", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      const staged = await gitApi.stageAuthorizedFiles(
        writeRequest(repo, lock, { files: ["work.txt"] }),
        signal,
      );
      assert.equal(staged.ok, true);
      const committed = await gitApi.commitAuthorized(
        writeRequest(repo, lock, {
          message: "candidate",
          evidence: await verifiedEvidence(repo),
        }),
        signal,
      );
      assert.equal(committed.ok, true);
      const pushed = await gitApi.pushAuthorized(
        writeRequest(repo, lock, {
          expectedHead: committed.candidateSha,
          candidateSha: committed.candidateSha,
          verifiedCandidateSha: committed.candidateSha,
          expectedRemoteSha: repo.baseSha,
        }),
        signal,
      );
      assert.equal(pushed.ok, false);
      assert.equal(pushed.reason, "unverified_candidate");
      assert.equal(git(repo.remote, ["rev-parse", "refs/heads/main"]), repo.baseSha);
    });
  });
});

test("rejects illegal action IDs and escaped intent evidence paths", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      const illegal = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_stage",
          actionId: "../escape",
          files: ["work.txt"],
          state,
        }),
        signal,
      );
      assert.equal(illegal.ok, false);
      assert.equal(illegal.reason, "invalid_action");
      const loaded = await stateApi.loadRun(state);
      assert.equal(loaded.unfinishedIntent, false);

      const unauthorized = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_stage",
          actionId: "stage-denied",
          files: ["work.txt"],
          state,
          authorization: { granted: false },
        }),
        signal,
      );
      assert.equal(unauthorized.reason, "unauthorized");
      const afterDenied = await stateApi.loadRun(state);
      assert.equal(afterDenied.unfinishedIntent, false);

      const outside = join(repo.root, "outside-intent.json");
      await writeFile(outside, "{}\n");
      const alias = join(
        state.stateRoot,
        state.planId,
        state.runId,
        "intent-stage-alias.json",
      );
      await symlink(outside, alias);
      await assert.rejects(
        () => stateApi.resolveSafeRunFile(state, "intent-stage-alias.json"),
        /escaped|symlink/,
      );
    });
  });
});

test("blocks reconciliation when intent evidence is modified", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      const inspection = await gitApi.inspectGit(
        { cwd: repo.root, remote: "origin", remoteBranch: "main" },
        signal,
      );
      const intentEvidence = await sealedIntent(state, "commit-tamper", "git_commit", {
        inspection,
        expectedHead: repo.baseSha,
        files: ["work.txt"],
      });
      const logRef = join(
        state.stateRoot,
        state.planId,
        state.runId,
        "intent-commit-tamper.json",
      );
      await writeFile(logRef, `${JSON.stringify(intentEvidence, null, 2)}\n`);
      await stateApi.saveIntent({
        ...state,
        intent: { actionId: "commit-tamper", kind: "git_commit", logRef },
      });
      intentEvidence.expectedHead = "0".repeat(40);
      await writeFile(logRef, `${JSON.stringify(intentEvidence, null, 2)}\n`);
      const reconciled = await writeApi.reconcilePendingGitWrite(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          authorization: authorization(repo),
          state,
        },
        signal,
      );
      assert.equal(reconciled.ok, false);
      assert.equal(reconciled.reason, "evidence_tampered");
      const loaded = await stateApi.loadRun(state);
      assert.equal(loaded.unfinishedIntent, true);
    });
  });
});

test("keeps the lock while a parent exited and a descendant ignores SIGTERM", async () => {
  await withRepo(async (repo) => {
    const acquired = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-a",
      runId: "run-parent",
    });
    assert.equal(acquired.ok, true);
    const logDirectory = join(repo.root, ".workflow", "verify-parent-exit");
    const running = verifyApi.runVerification(
      {
        cwd: repo.root,
        logDirectory,
        commands: [{ executable: process.execPath, args: [verifyParentExit] }],
      },
      new AbortController().signal,
    );
    let descendantPid = null;
    const deadline = Date.now() + 2_000;
    while (descendantPid === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const { readdir } = await import("node:fs/promises");
      try {
        const ids = await readdir(logDirectory);
        if (ids[0] !== undefined) {
          const text = await readFile(join(logDirectory, ids[0], "1.stdout.log"), "utf8");
          const pid = Number(text.trim());
          if (Number.isInteger(pid) && pid > 0) {
            descendantPid = pid;
          }
        }
      } catch {
        // Wait until the parent writes the descendant PID.
      }
    }
    assert.equal(descendantPid !== null, true);
    const blocked = await acquired.release();
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "children_running");
    const verified = await running;
    assert.equal(verified.ok, false);
    const stopDeadline = Date.now() + 4_000;
    while (isAlive(descendantPid) && Date.now() < stopDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(isAlive(descendantPid), false);
    const released = await acquired.release();
    assert.equal(released.ok, true);
  });
});

test("releases a workspace lock concurrently without deleting a later run lock", async () => {
  await withRepo(async (repo) => {
    const acquired = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-a",
      runId: "run-a",
    });
    assert.equal(acquired.ok, true);
    const [first, second] = await Promise.all([
      acquired.release(),
      acquired.release(),
      lockApi.releaseWorkspaceLock({
        cwd: repo.root,
        ownerToken: acquired.lock.ownerToken,
      }),
    ]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);

    const later = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-b",
      runId: "run-b",
    });
    assert.equal(later.ok, true);
    const stale = await Promise.all([
      acquired.release(),
      lockApi.releaseWorkspaceLock({
        cwd: repo.root,
        ownerToken: acquired.lock.ownerToken,
      }),
    ]);
    assert.equal(stale[0].ok, true);
    assert.equal(stale[1].reason, "not_owner");
    const stillLater = await lockApi.readWorkspaceLock({ cwd: repo.root });
    assert.equal(stillLater.ok, true);
    assert.equal(stillLater.lock.ownerToken, later.lock.ownerToken);
    await later.release();
  });
});

test("blocks recovery when HEAD is unchanged but workspace content changed", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      await gitApi.stageAuthorizedFiles(
        writeRequest(repo, lock, { files: ["work.txt"] }),
        signal,
      );
      const inspection = await gitApi.inspectGit(
        { cwd: repo.root, remote: "origin", remoteBranch: "main" },
        signal,
      );
      const intentEvidence = await sealedIntent(state, "commit-dirty", "git_commit", {
        inspection,
        expectedHead: repo.baseSha,
        files: ["work.txt"],
      });
      const logRef = join(
        state.stateRoot,
        state.planId,
        state.runId,
        "intent-commit-dirty.json",
      );
      await writeFile(logRef, `${JSON.stringify(intentEvidence, null, 2)}\n`);
      await stateApi.saveIntent({
        ...state,
        intent: { actionId: "commit-dirty", kind: "git_commit", logRef },
      });
      await writeFile(join(repo.root, "work.txt"), "changed-after-intent\n");
      const reconciled = await writeApi.reconcilePendingGitWrite(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          authorization: authorization(repo),
          state,
        },
        signal,
      );
      assert.equal(reconciled.ok, false);
      assert.equal(git(repo.root, ["rev-parse", "HEAD"]), repo.baseSha);
      const loaded = await stateApi.loadRun(state);
      assert.equal(loaded.unfinishedIntent, true);
    });
  });
});

test("recovers the candidate SHA after a recorded commit outcome", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      const staged = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_stage",
          actionId: "stage-recover",
          files: ["work.txt"],
          state,
        }),
        signal,
      );
      assert.equal(staged.ok, true);
      const committed = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_commit",
          actionId: "commit-recover",
          message: "candidate",
          evidence: await verifiedEvidence(repo),
          state,
        }),
        signal,
      );
      assert.equal(committed.ok, true);
      const loaded = await stateApi.loadRun(state);
      assert.equal(loaded.state.candidateSha, committed.candidateSha);
      const outcome = await gitApi.readGitEvidence(loaded.state.pendingAction.logRef);
      assert.equal(outcome.ok, true);
      assert.equal(outcome.evidence.kind, "git_commit_outcome");
      assert.equal(outcome.evidence.candidateSha, committed.candidateSha);
      assert.equal(outcome.evidence.parent, repo.baseSha);
      assert.equal(typeof outcome.evidence.tree, "string");
      assert.equal(typeof outcome.evidence.verificationEvidenceRef, "string");
      assert.equal(loaded.state.testEvidence.hash, outcome.evidence.verificationEvidenceHash);
    });
  });
});

test("does not recover a commit as success when verification evidence is missing", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      const staged = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_stage",
          actionId: "stage-missing",
          files: ["work.txt"],
          state,
        }),
        signal,
      );
      assert.equal(staged.ok, true);

      let writes = 0;
      stateApi.setRunStatePersistForTest({
        writeFile: async (handle, contents) => {
          writes += 1;
          if (writes >= 3) {
            throw new Error("fixture outcome write failure");
          }
          return handle.writeFile(contents, "utf8");
        },
        rename,
      });
      try {
        const committed = await writeApi.runAuthorizedGitWrite(
          writeRequest(repo, lock, {
            kind: "git_commit",
            actionId: "commit-missing",
            message: "candidate",
            evidence: await verifiedEvidence(repo),
            state,
          }),
          signal,
        );
        assert.equal(committed.reason, "outcome_persist_failed");
      } finally {
        stateApi.setRunStatePersistForTest(null);
      }

      const loaded = await stateApi.loadRun(state);
      await removeRunFile(loaded.state.testEvidence.logRef);
      const reconciled = await writeApi.reconcilePendingGitWrite(
        writeRequest(repo, lock, { state }),
        signal,
      );
      assert.equal(reconciled.ok, false);
      assert.equal(reconciled.reason, "blocked");
      const after = await stateApi.loadRun(state);
      assert.equal(after.unfinishedIntent, true);
    });
  });
});

test("rejects a commit outcome from another run", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_stage",
          actionId: "stage-run-a",
          files: ["work.txt"],
          state,
        }),
        signal,
      );
      const committed = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, lock, {
          kind: "git_commit",
          actionId: "commit-run-a",
          message: "candidate",
          evidence: await verifiedEvidence(repo),
          state,
        }),
        signal,
      );
      assert.equal(committed.ok, true);
      const otherPlan = planApi.parsePlan(`# Other

## Manifest

\`\`\`json
{
  "planId": "other-plan",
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
      await stateApi.initializeRun({
        stateRoot: state.stateRoot,
        planId: otherPlan.plan.planId,
        runId: "run-other",
        plan: otherPlan.plan,
        planHash: otherPlan.hash,
        workspace: repo.canonicalRoot,
        branch: "main",
      });
      const otherState = {
        stateRoot: state.stateRoot,
        planId: otherPlan.plan.planId,
        runId: "run-other",
        planHash: otherPlan.hash,
      };
      await lock.release();
      const otherLock = await lockApi.acquireWorkspaceLock({
        cwd: repo.root,
        planId: otherPlan.plan.planId,
        runId: "run-other",
      });
      assert.equal(otherLock.ok, true);
      try {
        const pushed = await gitApi.pushAuthorized(
          writeRequest(repo, otherLock, {
            expectedHead: committed.candidateSha,
            candidateSha: committed.candidateSha,
            expectedRemoteSha: repo.baseSha,
            commitOutcomeRef: committed.commitOutcomeRef,
            state: otherState,
          }),
          signal,
        );
        assert.equal(pushed.ok, false);
        assert.equal(pushed.reason, "unverified_candidate");
        assert.equal(git(repo.remote, ["rev-parse", "refs/heads/main"]), repo.baseSha);
      } finally {
        await otherLock.release();
      }
    });
  });
});

test("rejects evidence that is not registered in the checkpoint", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    await withLock(repo, async (lock) => {
      const staged = await gitApi.stageAuthorizedFiles(
        writeRequest(repo, lock, { files: ["work.txt"] }),
        signal,
      );
      assert.equal(staged.ok, true);
      const evidence = await verifiedEvidence(repo);
      const committed = await gitApi.commitAuthorized(
        writeRequest(repo, lock, {
          message: "candidate",
          evidence,
        }),
        signal,
      );
      assert.equal(committed.ok, true);
      const persisted = await persistCandidate(
        state,
        "commit-unregistered",
        repo,
        committed,
        evidence,
      );
      assert.equal(persisted.ok, true);
      const pushed = await gitApi.pushAuthorized(
        writeRequest(repo, lock, {
          expectedHead: committed.candidateSha,
          candidateSha: committed.candidateSha,
          expectedRemoteSha: repo.baseSha,
          commitOutcomeRef: persisted.commitOutcomeRef,
          verificationEvidenceRef: persisted.verificationEvidenceRef,
          state,
        }),
        signal,
      );
      assert.equal(pushed.ok, false);
      assert.equal(pushed.reason, "unverified_candidate");
    });
  });
});

test("refuses git writes and checkpoint updates when the lock run does not match", async () => {
  await withRepo(async (repo) => {
    const signal = new AbortController().signal;
    const state = await initializeFixtureRun(repo);
    await writeFile(join(repo.root, "work.txt"), "work\n");
    const acquired = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "other-plan",
      runId: "run-other",
    });
    assert.equal(acquired.ok, true);
    try {
      const staged = await writeApi.runAuthorizedGitWrite(
        writeRequest(repo, acquired, {
          kind: "git_stage",
          actionId: "stage-mismatch",
          files: ["work.txt"],
          state,
        }),
        signal,
      );
      assert.equal(staged.ok, false);
      assert.equal(staged.reason, "lock_required");
      const inspection = await gitApi.inspectGit({ cwd: repo.root }, signal);
      assert.equal(inspection.staged.length, 0);
      const loaded = await stateApi.loadRun(state);
      assert.equal(loaded.unfinishedIntent, false);
      assert.equal(loaded.state.history.length, 1);
    } finally {
      await acquired.release();
    }
  });
});

test("concurrent lock release does not drop a later run lock", async () => {
  await withRepo(async (repo) => {
    const first = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-1",
      runId: "run-1",
    });
    assert.equal(first.ok, true);
    const [left, right] = await Promise.all([
      first.release(),
      lockApi.releaseWorkspaceLock({
        cwd: repo.root,
        ownerToken: first.lock.ownerToken,
      }),
    ]);
    assert.equal(left.ok, true);
    assert.equal(right.ok, true);

    const second = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: "plan-2",
      runId: "run-2",
    });
    assert.equal(second.ok, true);
    const stale = await lockApi.releaseWorkspaceLock({
      cwd: repo.root,
      ownerToken: first.lock.ownerToken,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "not_owner");
    const lateHandle = await first.release();
    assert.equal(lateHandle.alreadyReleased, true);
    const held = await lockApi.readWorkspaceLock({ cwd: repo.root });
    assert.equal(held.lock.ownerToken, second.lock.ownerToken);
    assert.equal(held.lock.runId, "run-2");
    await second.release();
  });
});

test("rejects git writes when a custom state root belongs to another workspace", async () => {
  await withRepo(async (repoA) => {
    await withRepo(async (repoB) => {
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
      const stateRoot = join(repoB.root, ".orcell-other-state");
      const initialized = await stateApi.initializeRun({
        stateRoot,
        planId: plan.plan.planId,
        runId: "run-b",
        plan: plan.plan,
        planHash: plan.hash,
        workspace: repoB.canonicalRoot,
        branch: "main",
      });
      assert.equal(initialized.ok, true);
      const state = {
        stateRoot,
        planId: plan.plan.planId,
        runId: "run-b",
      };
      const lock = await lockApi.acquireWorkspaceLock({
        cwd: repoA.root,
        planId: state.planId,
        runId: state.runId,
      });
      assert.equal(lock.ok, true);
      try {
        await writeFile(join(repoA.root, "work.txt"), "work\n");
        const staged = await writeApi.runAuthorizedGitWrite(
          writeRequest(repoA, lock, {
            kind: "git_stage",
            actionId: "stage-foreign",
            files: ["work.txt"],
            state,
          }),
          signal,
        );
        assert.equal(staged.ok, false);
        assert.equal(staged.reason, "identity_mismatch");
        const inspection = await gitApi.inspectGit({ cwd: repoA.root }, signal);
        assert.equal(inspection.staged.length, 0);
        assert.equal(git(repoA.root, ["rev-parse", "HEAD"]), repoA.baseSha);
        const loaded = await stateApi.loadRun(state);
        assert.equal(loaded.unfinishedIntent, false);
        assert.equal(loaded.state.history.length, 1);
        assert.equal(loaded.state.workspace, repoB.canonicalRoot);
        const reconciled = await writeApi.reconcilePendingGitWrite(
          {
            cwd: repoA.root,
            lockOwnerToken: lock.lock.ownerToken,
            authorization: authorization(repoA),
            state,
          },
          signal,
        );
        assert.equal(reconciled.ok, false);
        assert.equal(reconciled.reason, "identity_mismatch");
        const after = await stateApi.loadRun(state);
        assert.equal(after.unfinishedIntent, false);
        assert.equal(after.state.history.length, 1);
      } finally {
        await lock.release();
      }
    });
  });
});
