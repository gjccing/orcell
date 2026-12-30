import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { readFile, storedContents, writeFile } from "./run-files.mjs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { runProcess, throwIfAborted } from "./process.mjs";
import { inspectGit } from "./git-workspace.mjs";
import { loadRun, resolveSafeRunFile, saveIntent, saveOutcome, updateRun } from "./run-state.mjs";
import { acquireWorkspaceLock, readWorkspaceLock } from "./workspace-lock.mjs";

const SHA_PATTERN = /^[0-9a-f]{40}$/;

export async function synchronizeCandidate(request, signal) {
  throwIfAborted(signal);
  let acquired = null;
  try {
    if (request.lockOwnerToken === undefined) {
      acquired = await acquireWorkspaceLock({
        cwd: request.cwd, planId: request.state.planId, runId: request.state.runId,
      }, signal);
      if (!acquired.ok) return acquired;
    }
    const lock = await readWorkspaceLock({ cwd: request.cwd }, signal);
    if (!lock.ok || lock.lock.ownerToken !== (acquired?.lock.ownerToken ?? request.lockOwnerToken) ||
        lock.lock.planId !== request.state.planId || lock.lock.runId !== request.state.runId) {
      return { ok: false, reason: "lock_required" };
    }
    const loaded = await loadRun(request.state);
    if (!loaded.ok) return loaded;
    if (loaded.unfinishedIntent) return { ok: false, reason: "unfinished_intent", state: loaded.state };
    const inspection = await inspectGit({
      cwd: request.cwd, remote: request.remote, remoteBranch: request.remoteBranch,
    }, signal);
    if (inspection.remoteQuery === "failed") return { ok: false, reason: "remote_unavailable" };
    if (loaded.state.workspace !== inspection.canonicalRoot ||
        lock.lock.workspace !== inspection.canonicalRoot || loaded.state.branch !== inspection.branch) {
      return { ok: false, reason: "identity_mismatch" };
    }
    return await synchronizeHeld(request, loaded, inspection, signal);
  } finally {
    if (acquired?.ok) await acquired.release();
  }
}

async function synchronizeHeld(request, loaded, inspection, signal) {
  if (
    typeof request.candidateBranch !== "string" ||
    request.candidateBranch.trim() === "" ||
    ["main", "master", inspection.branch].includes(request.candidateBranch)
  ) {
    return { ok: false, reason: "invalid_candidate_branch", state: loaded.state };
  }
  if (
    loaded.state.baseSha !== inspection.remoteSha ||
    request.expectedFormalRemoteSha !== inspection.remoteSha
  ) {
    return { ok: false, reason: "git_identity_conflict", state: loaded.state };
  }

  const validRef = await git(inspection.canonicalRoot, ["check-ref-format", `refs/heads/${request.candidateBranch}`], signal);
  if (!validRef.ok) return { ok: false, reason: "invalid_candidate_branch" };
  const fetched = await git(inspection.canonicalRoot, [
    "fetch", "--no-tags",
    request.remote ?? "origin",
    `refs/heads/${request.candidateBranch}`,
  ], signal);
  if (!fetched.ok) {
    return { ok: false, reason: "candidate_fetch_failed", state: loaded.state };
  }
  const resolved = await git(inspection.canonicalRoot, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], signal);
  const fetchedSha = resolved.stdout.trim().toLowerCase();
  if (!resolved.ok || !SHA_PATTERN.test(fetchedSha)) {
    return { ok: false, reason: "candidate_fetch_failed", state: loaded.state };
  }
  if (request.expectedCandidateSha !== fetchedSha) {
    return { ok: false, reason: "git_identity_conflict", state: loaded.state };
  }

  const ancestor = await git(inspection.canonicalRoot,
    ["merge-base", "--is-ancestor", loaded.state.baseSha, fetchedSha], signal);
  if (!ancestor.ok) return { ok: false, reason: "candidate_base_mismatch", state: loaded.state };
  // Every development round must publish a new commit on this phase's branch.
  if (fetchedSha === loaded.state.baseSha) {
    return { ok: false, reason: "candidate_not_advanced", state: loaded.state };
  }
  const previous = await previousCandidate(loaded.state, request.state);
  if (loaded.state.currentStage === "fixed" &&
      (!previous || previous.branch !== request.candidateBranch || previous.sha === fetchedSha ||
       !(await git(inspection.canonicalRoot, ["merge-base", "--is-ancestor", previous.sha, fetchedSha], signal)).ok)) {
    return { ok: false, reason: "candidate_not_advanced", state: loaded.state };
  }
  if (request.protectController === true) {
    const scope = await verifyCandidateScope({
      cwd: inspection.canonicalRoot, baseSha: loaded.state.baseSha, candidateSha: fetchedSha,
      planPath: request.planPath,
    }, signal);
    if (!scope.ok) return { ...scope, state: loaded.state };
  }
  if (inspection.staged.length > 0) return { ok: false, reason: "workspace_changed", state: loaded.state };
  const reused = await workingTreeMatches(inspection.canonicalRoot, fetchedSha, signal);
  let fromSha = "HEAD";
  if (!reused && !inspection.clean) {
    if (!previous || !(await workingTreeMatches(inspection.canonicalRoot, previous.sha, signal))) {
      return { ok: false, reason: "workspace_changed", state: loaded.state };
    }
    fromSha = previous.sha;
  }
  const actionId = request.actionId ?? `sync-${randomUUID()}`;
  const intent = await saveIntent({
    ...request.state,
    intent: { actionId, kind: "candidate_sync" },
  });
  if (!intent.ok) {
    return intent;
  }

  const applied = reused ? { ok: true } : await applyCandidateTree(
    inspection.canonicalRoot, fetchedSha, signal, fromSha,
  );
  if (!applied.ok) {
    return { ...applied, state: (await loadRun(request.state)).state, unfinishedIntent: true };
  }

  const after = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  if (after.headSha !== inspection.headSha || after.remoteSha !== inspection.remoteSha ||
      !(await workingTreeMatches(inspection.canonicalRoot, fetchedSha, signal))) {
    return { ok: false, reason: "git_identity_conflict", state: loaded.state };
  }
  const evidence = await resolveSafeRunFile(request.state, `${actionId}.json`);
  const contents = storedContents(evidence.path, JSON.stringify({ actionId, phase: loaded.state.currentPhase, sha: fetchedSha, branch: request.candidateBranch }));
  await writeFile(evidence.path, contents, { flag: "wx", mode: 0o600 });
  const outcome = await saveOutcome({
    ...request.state,
    outcome: {
      actionId,
      kind: "candidate_sync",
      result: "completed",
      logRef: evidence.path,
      hash: createHash("sha256").update(contents).digest("hex"),
      status: "running",
    },
  });
  if (!outcome.ok) {
    return outcome;
  }
  const updated = await updateRun({
    ...request.state,
    patch: { currentStage: "synchronized", status: "running", candidateSha: null, testEvidence: null, reviewVerdict: null },
  });
  if (!updated.ok) return updated;
  return {
    ok: true,
    reused,
    candidateSha: fetchedSha,
    candidateBranch: request.candidateBranch,
    state: updated.state,
  };
}

async function previousCandidate(state, ref) {
  const event = state.history.findLast(event => event.event === "outcome" && event.kind === "candidate_sync" &&
    event.phase === state.currentPhase && event.outcome?.result === "completed");
  if (!event) return null;
  const file = await resolveSafeRunFile(ref, `${event.actionId}.json`);
  if (file.path !== event.logRef) return null;
  const data = await readFile(file.path, "utf8");
  if (createHash("sha256").update(data).digest("hex") !== event.outcome.hash) return null;
  const record = JSON.parse(data);
  return record.actionId === event.actionId && record.phase === state.currentPhase &&
    SHA_PATTERN.test(record.sha) ? record : null;
}

async function applyCandidateTree(cwd, candidateSha, signal, fromSha = "HEAD") {
  const diff = await git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--binary", "--full-index", fromSha, candidateSha, "--"], signal);
  if (!diff.ok) {
    return { ok: false, reason: "candidate_diff_failed" };
  }
  if (diff.stdout.trim() === "") {
    return { ok: true };
  }
  const applied = await runProcess({
    executable: "git",
    args: ["-C", cwd, "apply", "--whitespace=nowarn"],
    cwd,
    prompt: diff.stdout,
    signal,
    managed: true,
  });
  if (!applied.ok || applied.exitCode !== 0) {
    return { ok: false, reason: "candidate_apply_failed" };
  }
  return { ok: true };
}

// The self-hosting experiment must not modify the controller which verifies it.
// The total phase diff is checked, including deletions and renames, before any
// candidate code runs. Other workflows may choose not to protect these paths.
export async function verifyCandidateScope({ cwd, baseSha, candidateSha, planPath }, signal) {
  if (!SHA_PATTERN.test(baseSha ?? "") || !SHA_PATTERN.test(candidateSha ?? "")) {
    return { ok: false, reason: "candidate_scope_unconfirmed" };
  }
  const result = await git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-relative",
    "--ignore-submodules=none", "--no-renames", "--name-only", "-z", "--end-of-options", baseSha, candidateSha, "--"], signal);
  if (!result.ok) return { ok: false, reason: "candidate_scope_unconfirmed" };
  const planRelative = typeof planPath === "string" ? relative(cwd, planPath) : null;
  const protectedPlan = planRelative && !isAbsolute(planRelative) && planRelative !== ".." &&
    !planRelative.startsWith(".." + sep) ? planRelative.split(sep).join("/") : null;
  const paths = result.stdout.split("\0").filter(Boolean);
  const forbidden = paths.filter(path => path === "AGENTS.md" ||
    path === "development" || path.startsWith("development/") || path === protectedPlan);
  return forbidden.length > 0
    ? { ok: false, reason: "protected_path_changed", paths: forbidden }
    : { ok: true };
}

export async function workingTreeMatchesCandidate(cwd, candidateSha, signal) {
  return workingTreeMatches(cwd, candidateSha, signal);
}

async function workingTreeMatches(cwd, candidateSha, signal) {
  // Compare the entire non-ignored working tree, including added/deleted files
  // and mode changes, without altering the real Git index.
  const directory = await mkdtemp(join(tmpdir(), "orcell-candidate-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(directory, "index") };
  try {
    const read = await git(cwd, ["read-tree", "HEAD"], signal, env);
    if (!read.ok) return false;
    const add = await git(cwd, ["add", "-A", "--", "."], signal, env);
    if (!add.ok) return false;
    const work = await git(cwd, ["write-tree"], signal, env);
    const expected = await git(cwd, ["rev-parse", `${candidateSha}^{tree}`], signal);
    return work.ok && expected.ok && work.stdout.trim() === expected.stdout.trim();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function git(cwd, args, signal, env) {
  const result = await runProcess({
    executable: "git",
    args: ["-C", cwd, ...args],
    cwd,
    prompt: null,
    signal: signal ?? new AbortController().signal,
    managed: true,
    env,
  });
  return {
    ok: result.ok && result.exitCode === 0,
    exitCode: result.exitCode,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}
