import {
  commitAuthorized,
  inspectGit,
  pushAuthorized,
  reconcileGitWrite,
  stageAuthorizedFiles,
} from "./git-workspace.mjs";
import { loadRun, saveIntent, saveOutcome } from "./run-state.mjs";

export async function runAuthorizedGitWrite(request, signal) {
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.unfinishedIntent) {
    const reconciled = await reconcileGitWrite(
      {
        cwd: request.cwd,
        remote: request.authorization?.remote,
        remoteBranch: request.authorization?.remoteBranch,
        pendingAction: loaded.state.pendingAction,
        intendedFiles: request.files,
        baseSha: request.authorization?.baseSha,
        candidateSha: request.candidateSha,
        previousRemoteSha: request.previousRemoteSha,
      },
      signal,
    );
    return {
      ok: false,
      reason: reconciled.ok ? reconciled.status : reconciled.reason,
      inspection: reconciled.inspection,
      state: loaded.state,
    };
  }

  const intent = await saveIntent({
    ...request.state,
    intent: {
      actionId: request.actionId,
      kind: request.kind,
      logRef: request.logRef ?? null,
    },
  });
  if (!intent.ok) {
    return intent;
  }

  let result;
  try {
    if (request.kind === "git_stage") {
      result = await stageAuthorizedFiles(request, signal);
    } else if (request.kind === "git_commit") {
      result = await commitAuthorized(request, signal);
    } else if (request.kind === "git_push") {
      result = await pushAuthorized(request, signal);
    } else {
      result = { ok: false, reason: "unknown_pending_action" };
    }
  } catch {
    const inspection = await inspectGit(request, signal);
    return {
      ok: false,
      reason: "ambiguous_write",
      inspection,
      state: intent.state,
    };
  }

  if (!result.ok) {
    const inspection = result.inspection ?? (await inspectGit(request, signal));
    return { ...result, inspection, state: intent.state };
  }

  const outcome = await saveOutcome({
    ...request.state,
    outcome: {
      actionId: request.actionId,
      kind: request.kind,
      result: "completed",
      logRef: request.logRef ?? null,
    },
  });
  return { ...result, state: outcome.state };
}

export async function reconcilePendingGitWrite(request, signal) {
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  return reconcileGitWrite(
    {
      cwd: request.cwd,
      remote: request.authorization?.remote ?? request.remote,
      remoteBranch: request.authorization?.remoteBranch ?? request.remoteBranch,
      pendingAction: loaded.state.pendingAction,
      intendedFiles: request.files,
      baseSha: request.authorization?.baseSha ?? request.baseSha,
      candidateSha: request.candidateSha ?? loaded.state.candidateSha,
      previousRemoteSha: request.previousRemoteSha,
    },
    signal,
  );
}
