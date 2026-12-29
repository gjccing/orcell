import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  commitAuthorized,
  fingerprintWorkspace,
  hashWorkingFiles,
  inspectGit,
  pushAuthorized,
  reconcileGitWrite,
  stageAuthorizedFiles,
} from "./git-workspace.mjs";
import { loadRun, runStateDirectory, saveIntent, saveOutcome } from "./run-state.mjs";

export async function runAuthorizedGitWrite(request, signal) {
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.unfinishedIntent) {
    const reconciled = await reconcilePendingGitWrite(request, signal);
    return {
      ok: false,
      reason: reconciled.ok ? reconciled.status : reconciled.reason,
      inspection: reconciled.inspection,
      state: loaded.state,
    };
  }

  const inspection = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.authorization?.remote,
      remoteBranch: request.authorization?.remoteBranch,
    },
    signal,
  );
  const content = await fingerprintWorkspace(request.cwd, signal);
  const files = request.files ?? [];
  const intentEvidence = {
    workspace: inspection.canonicalRoot,
    branch: inspection.branch,
    expectedHead: request.expectedHead,
    remote: request.authorization?.remote ?? null,
    remoteBranch: request.authorization?.remoteBranch ?? null,
    expectedRemoteSha: request.expectedRemoteSha ?? inspection.remoteSha,
    contentFingerprint: content.fingerprint,
    expectedTree: content.indexTree,
    files,
    fileHashes: await hashWorkingFiles(request.cwd, files, signal),
    candidateSha: request.candidateSha ?? null,
    evidenceRef: request.evidenceRef ?? request.evidence?.logRefs?.[0] ?? null,
    expectedResult: expectedResultFor(request.kind),
  };
  const logRef = await writeIntentEvidence(
    request.state,
    request.actionId,
    intentEvidence,
  );

  const intent = await saveIntent({
    ...request.state,
    intent: {
      actionId: request.actionId,
      kind: request.kind,
      logRef,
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
    return {
      ok: false,
      reason: "ambiguous_write",
      inspection: await inspectGit(request, signal),
      state: intent.state,
    };
  }

  if (!result.ok) {
    return {
      ...result,
      inspection: result.inspection ?? (await inspectGit(request, signal)),
      state: intent.state,
    };
  }

  const outcome = await saveOutcome({
    ...request.state,
    outcome: {
      actionId: request.actionId,
      kind: request.kind,
      result: "completed",
      logRef,
    },
  });
  if (!outcome.ok) {
    return {
      ok: false,
      reason: "outcome_persist_failed",
      inspection: result.inspection,
      candidateSha: result.candidateSha,
      remoteSha: result.remoteSha,
      state: intent.state,
      unfinishedIntent: true,
    };
  }
  return { ...result, state: outcome.state };
}

export async function reconcilePendingGitWrite(request, signal) {
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  const intentEvidence = await readIntentEvidence(
    loaded.state.pendingAction?.logRef,
  );
  return reconcileGitWrite(
    {
      cwd: request.cwd,
      remote:
        intentEvidence?.remote ??
        request.authorization?.remote ??
        request.remote,
      remoteBranch:
        intentEvidence?.remoteBranch ??
        request.authorization?.remoteBranch ??
        request.remoteBranch,
      pendingAction: loaded.state.pendingAction,
      intentEvidence,
    },
    signal,
  );
}

function expectedResultFor(kind) {
  if (kind === "git_stage") {
    return "staged";
  }
  if (kind === "git_commit") {
    return "committed";
  }
  if (kind === "git_push") {
    return "pushed";
  }
  return "unknown";
}

async function writeIntentEvidence(state, actionId, evidence) {
  const directory = runStateDirectory(
    state.stateRoot,
    state.planId,
    state.runId,
  );
  const path = join(directory, `intent-${actionId}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`, { flag: "wx" });
  return path;
}

async function readIntentEvidence(logRef) {
  if (typeof logRef !== "string" || logRef.trim() === "") {
    return null;
  }
  try {
    return JSON.parse(await readFile(logRef, "utf8"));
  } catch {
    return null;
  }
}
