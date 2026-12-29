import { runProcess, throwIfAborted } from "./process.mjs";
import { inspectGit } from "./git-workspace.mjs";
import { loadRun, saveIntent, saveOutcome, updateRun } from "./run-state.mjs";
import { acquireWorkspaceLock, readWorkspaceLock } from "./workspace-lock.mjs";

const SHA_PATTERN = /^[0-9a-f]{40}$/;

export async function synchronizeCandidate(request, signal) {
  throwIfAborted(signal);
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  const inspection = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  if (inspection.remoteQuery === "failed") {
    return { ok: false, reason: "remote_unavailable", state: loaded.state };
  }
  if (
    loaded.state.workspace !== inspection.canonicalRoot ||
    loaded.state.branch !== inspection.branch
  ) {
    return { ok: false, reason: "identity_mismatch", state: loaded.state };
  }
  let lock = await readWorkspaceLock({ cwd: request.cwd }, signal);
  let acquired = null;
  if (!lock.ok) {
    acquired = await acquireWorkspaceLock(
      {
        cwd: request.cwd,
        planId: loaded.state.planId,
        runId: loaded.state.runId,
      },
      signal,
    );
    if (!acquired.ok) {
      return { ok: false, reason: acquired.reason ?? "lock_required", state: loaded.state };
    }
    lock = { ok: true, lock: acquired.lock };
  }
  if (
    lock.lock.planId !== loaded.state.planId ||
    lock.lock.runId !== loaded.state.runId
  ) {
    if (acquired?.ok) {
      await acquired.release();
    }
    return { ok: false, reason: "lock_required", state: loaded.state };
  }
  try {
    return await synchronizeHeld(request, loaded, inspection, signal);
  } finally {
    if (acquired?.ok) {
      await acquired.release();
    }
  }
}

async function synchronizeHeld(request, loaded, inspection, signal) {
  if (
    typeof request.candidateBranch !== "string" ||
    request.candidateBranch.trim() === "" ||
    request.candidateBranch === inspection.branch
  ) {
    return { ok: false, reason: "invalid_candidate_branch", state: loaded.state };
  }
  if (
    request.expectedFormalRemoteSha !== undefined &&
    inspection.remoteSha !== request.expectedFormalRemoteSha
  ) {
    return { ok: false, reason: "git_identity_conflict", state: loaded.state };
  }

  const fetched = await git(inspection.canonicalRoot, [
    "fetch",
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
  if (
    typeof request.expectedCandidateSha === "string" &&
    request.expectedCandidateSha !== fetchedSha
  ) {
    return { ok: false, reason: "git_identity_conflict", state: loaded.state };
  }

  if (!inspection.clean) {
    if (await workingTreeMatches(inspection.canonicalRoot, fetchedSha, signal)) {
      return {
        ok: true,
        reused: true,
        candidateSha: fetchedSha,
        candidateBranch: request.candidateBranch,
        state: loaded.state,
      };
    }
    if (
      typeof request.previousCandidateSha === "string" &&
      SHA_PATTERN.test(request.previousCandidateSha) &&
      (await workingTreeMatches(inspection.canonicalRoot, request.previousCandidateSha, signal))
    ) {
      const updated = await applyCandidateTree(
        inspection.canonicalRoot,
        fetchedSha,
        signal,
        request.previousCandidateSha,
      );
      if (!updated.ok) {
        return { ...updated, state: loaded.state };
      }
      return {
        ok: true,
        reused: false,
        candidateSha: fetchedSha,
        candidateBranch: request.candidateBranch,
        state: loaded.state,
      };
    }
    return { ok: false, reason: "workspace_changed", state: loaded.state };
  }

  if (await workingTreeMatches(inspection.canonicalRoot, fetchedSha, signal)) {
    return {
      ok: true,
      reused: true,
      candidateSha: fetchedSha,
      candidateBranch: request.candidateBranch,
      state: loaded.state,
    };
  }

  const actionId = request.actionId ?? `sync-${Date.now()}`;
  const intent = await saveIntent({
    ...request.state,
    intent: { actionId, kind: "candidate_sync" },
  });
  if (!intent.ok) {
    return intent;
  }

  const applied = await applyCandidateTree(
    inspection.canonicalRoot,
    fetchedSha,
    signal,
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
  if (after.headSha !== inspection.headSha) {
    return { ok: false, reason: "git_identity_conflict", state: loaded.state };
  }
  const outcome = await saveOutcome({
    ...request.state,
    outcome: {
      actionId,
      kind: "candidate_sync",
      result: "completed",
      status: "running",
    },
  });
  if (!outcome.ok) {
    return outcome;
  }
  const updated = await updateRun({
    ...request.state,
    patch: { currentStage: "synchronized", status: "running" },
  });
  return {
    ok: true,
    reused: false,
    candidateSha: fetchedSha,
    candidateBranch: request.candidateBranch,
    state: updated.ok ? updated.state : outcome.state,
  };
}

async function applyCandidateTree(cwd, candidateSha, signal, fromSha = "HEAD") {
  const diff = await git(cwd, ["diff", "--binary", "--full-index", fromSha, candidateSha], signal);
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

async function workingTreeMatches(cwd, candidateSha, signal) {
  const candidateFiles = await git(cwd, ["ls-tree", "-r", "--name-only", candidateSha], signal);
  const headFiles = await git(cwd, ["ls-tree", "-r", "--name-only", "HEAD"], signal);
  const untracked = await git(cwd, ["ls-files", "--others", "--exclude-standard"], signal);
  if (!candidateFiles.ok || !headFiles.ok || !untracked.ok) {
    return false;
  }
  const expected = new Set(candidateFiles.stdout.split(/\r?\n/).filter(Boolean));
  const present = new Set([
    ...headFiles.stdout.split(/\r?\n/).filter(Boolean),
    ...untracked.stdout.split(/\r?\n/).filter(Boolean),
  ]);
  for (const file of expected) {
    if (!present.has(file)) {
      return false;
    }
    const workHash = await git(cwd, ["hash-object", "--", file], signal);
    const candidateHash = await git(cwd, ["rev-parse", `${candidateSha}:${file}`], signal);
    if (!workHash.ok || !candidateHash.ok || workHash.stdout.trim() !== candidateHash.stdout.trim()) {
      return false;
    }
  }
  for (const file of present) {
    if (!expected.has(file)) {
      const headHash = await git(cwd, ["rev-parse", `HEAD:${file}`], signal);
      if (headHash.ok) {
        return false;
      }
    }
  }
  return true;
}

async function git(cwd, args, signal) {
  const result = await runProcess({
    executable: "git",
    args: ["-C", cwd, ...args],
    cwd,
    prompt: null,
    signal: signal ?? new AbortController().signal,
    managed: true,
  });
  return {
    ok: result.ok && result.exitCode === 0,
    exitCode: result.exitCode,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}
