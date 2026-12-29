import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import {
  authorizeGitWrite,
  commitAuthorized,
  fingerprintWorkspace,
  hashWorkingFiles,
  inspectGit,
  pushAuthorized,
  readGitEvidence,
  reconcileGitWrite,
  sealGitEvidence,
  stageAuthorizedFiles,
  verifyCommitEvidence,
} from "./git-workspace.mjs";
import { isSafeIdentifier } from "./plan.mjs";
import {
  loadRun,
  resolveSafeRunFile,
  saveIntent,
  saveOutcome,
  updateRun,
} from "./run-state.mjs";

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
      candidateSha: reconciled.candidateSha,
      remoteSha: reconciled.remoteSha,
      state: reconciled.state ?? loaded.state,
    };
  }

  const prepared = await prepareAuthorizedWrite(request, loaded.state, signal);
  if (!prepared.ok) {
    return prepared;
  }

  const intentEvidence = sealGitEvidence({
    kind: "git_intent",
    actionId: request.actionId,
    operation: request.kind,
    planId: loaded.state.planId,
    runId: loaded.state.runId,
    workspace: prepared.inspection.canonicalRoot,
    branch: prepared.inspection.branch,
    expectedHead: request.expectedHead,
    remote: request.authorization?.remote ?? null,
    remoteBranch: request.authorization?.remoteBranch ?? null,
    expectedRemoteSha: request.expectedRemoteSha ?? prepared.inspection.remoteSha,
    contentFingerprint: prepared.content.fingerprint,
    expectedTree: prepared.content.indexTree,
    staged: prepared.inspection.staged,
    unstaged: prepared.inspection.unstaged,
    untracked: prepared.inspection.untracked,
    files: request.files ?? [],
    fileHashes: await hashWorkingFiles(request.cwd, request.files ?? [], signal),
    candidateSha: prepared.candidateSha,
    evidenceRef: prepared.verificationEvidenceRef,
    expectedResult: expectedResultFor(request.kind),
  });
  const logRef = await writeRunEvidence(
    request.state,
    `intent-${request.actionId}.json`,
    intentEvidence,
  );
  if (!logRef.ok) {
    return logRef;
  }

  const intent = await saveIntent({
    ...request.state,
    intent: {
      actionId: request.actionId,
      kind: request.kind,
      logRef: logRef.path,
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
      result = await pushAuthorized(
        {
          ...request,
          candidateSha: prepared.candidateSha,
          commitOutcomeRef: prepared.commitOutcomeRef,
          verificationEvidenceRef: prepared.verificationEvidenceRef,
        },
        signal,
      );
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

  const recorded = await persistSuccessfulOutcome({
    request,
    state: request.state,
    intentState: intent.state,
    result,
    prepared,
    logRef: logRef.path,
  });
  if (!recorded.ok) {
    return recorded;
  }
  return { ...result, ...recorded };
}

export async function reconcilePendingGitWrite(request, signal) {
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  const intentRead = await readGitEvidence(loaded.state.pendingAction?.logRef);
  const intentEvidence = intentRead.ok ? intentRead.evidence : null;
  const reconciled = await reconcileGitWrite(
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
  if (!intentRead.ok && loaded.unfinishedIntent) {
    return {
      ok: false,
      reason: intentRead.reason,
      inspection: reconciled.inspection,
      state: loaded.state,
    };
  }
  if (!reconciled.ok || reconciled.status !== "completed_unrecorded") {
    return { ...reconciled, state: loaded.state };
  }

  const recorded = await persistSuccessfulOutcome({
    request: {
      ...request,
      actionId: loaded.state.pendingAction.actionId,
      kind: loaded.state.pendingAction.kind,
      evidence: request.evidence,
    },
    state: request.state,
    intentState: loaded.state,
    result: {
      ok: true,
      inspection: reconciled.inspection,
      candidateSha: reconciled.candidateSha,
      remoteSha: reconciled.remoteSha,
      parent: reconciled.parent,
      tree: reconciled.tree,
    },
    prepared: {
      candidateSha: reconciled.candidateSha ?? intentEvidence?.candidateSha ?? null,
      verificationEvidenceRef: intentEvidence?.evidenceRef ?? null,
      commitOutcomeRef: null,
    },
    logRef: loaded.state.pendingAction.logRef,
    reconciled: true,
  });
  if (!recorded.ok) {
    return {
      ...recorded,
      inspection: reconciled.inspection,
      unfinishedIntent: true,
    };
  }
  return {
    ...reconciled,
    ...recorded,
  };
}

export async function persistCommitRecords(state, actionId, record) {
  if (!isSafeIdentifier(actionId)) {
    return { ok: false, reason: "invalid_action" };
  }
  const evidence = sealGitEvidence({
    kind: "verification_evidence",
    workspace: record.evidence.workspace,
    branch: record.evidence.branch,
    headSha: record.evidence.headSha,
    contentFingerprint: record.evidence.contentFingerprint,
    indexTree: record.evidence.indexTree,
    passed: record.evidence.passed,
    failed: record.evidence.failed,
    logRefs: record.evidence.logRefs,
  });
  const evidenceWrite = await writeRunEvidence(
    state,
    `verify-${actionId}.json`,
    evidence,
  );
  if (!evidenceWrite.ok) {
    return evidenceWrite;
  }
  const outcome = sealGitEvidence({
    kind: "git_commit_outcome",
    actionId,
    workspace: record.evidence.workspace,
    branch: record.evidence.branch,
    candidateSha: record.candidateSha,
    parent: record.parent,
    tree: record.tree,
    verificationEvidenceRef: evidenceWrite.path,
    verificationEvidenceHash: evidence.hash,
  });
  const outcomeWrite = await writeRunEvidence(
    state,
    `outcome-${actionId}.json`,
    outcome,
  );
  if (!outcomeWrite.ok) {
    return outcomeWrite;
  }
  return {
    ok: true,
    verificationEvidenceRef: evidenceWrite.path,
    verificationEvidenceHash: evidence.hash,
    commitOutcomeRef: outcomeWrite.path,
    outcome,
  };
}

async function prepareAuthorizedWrite(request, state, signal) {
  if (!isSafeIdentifier(request.actionId)) {
    return { ok: false, reason: "invalid_action" };
  }
  if (
    request.state.planId !== state.planId ||
    request.state.runId !== state.runId
  ) {
    return { ok: false, reason: "identity_mismatch" };
  }
  const operation = operationFor(request.kind);
  if (operation === null) {
    return { ok: false, reason: "unknown_pending_action" };
  }
  const auth = await authorizeGitWrite(request, operation, signal);
  if (!auth.ok) {
    return auth;
  }

  let candidateSha = request.candidateSha ?? null;
  let commitOutcomeRef = request.commitOutcomeRef ?? null;
  let verificationEvidenceRef =
    request.verificationEvidenceRef ?? request.evidenceRef ?? null;

  if (request.kind === "git_commit") {
    const evidenceCheck = verifyCommitEvidence(request.evidence, auth.inspection);
    if (!evidenceCheck.ok) {
      return evidenceCheck;
    }
    const persisted = await persistVerificationEvidence(
      request.state,
      request.actionId,
      request.evidence,
    );
    if (!persisted.ok) {
      return persisted;
    }
    verificationEvidenceRef = persisted.path;
  }

  if (request.kind === "git_push") {
    const located = await locatePersistedCandidate(request, state, signal);
    if (!located.ok) {
      return located;
    }
    candidateSha = located.candidateSha;
    commitOutcomeRef = located.commitOutcomeRef;
    verificationEvidenceRef = located.verificationEvidenceRef;
  }

  const inspection = auth.inspection;
  const content = await fingerprintWorkspace(request.cwd, signal);
  return {
    ok: true,
    inspection,
    content,
    candidateSha,
    commitOutcomeRef,
    verificationEvidenceRef,
  };
}

async function persistVerificationEvidence(state, actionId, evidence) {
  const sealed = sealGitEvidence({
    kind: "verification_evidence",
    workspace: evidence.workspace,
    branch: evidence.branch,
    headSha: evidence.headSha,
    contentFingerprint: evidence.contentFingerprint,
    indexTree: evidence.indexTree,
    passed: evidence.passed,
    failed: evidence.failed,
    logRefs: evidence.logRefs,
  });
  return writeRunEvidence(state, `verify-${actionId}.json`, sealed);
}

async function locatePersistedCandidate(request, state, signal) {
  let commitOutcomeRef = request.commitOutcomeRef ?? null;
  if (commitOutcomeRef === null) {
    const lastCommit = [...state.history]
      .reverse()
      .find(
        (entry) =>
          entry.kind === "git_commit" && entry.actionStatus === "outcome",
      );
    commitOutcomeRef = lastCommit?.logRef ?? null;
  }
  if (typeof commitOutcomeRef !== "string") {
    return { ok: false, reason: "unverified_candidate" };
  }
  const outcomeRead = await readGitEvidence(commitOutcomeRef);
  if (!outcomeRead.ok) {
    return {
      ok: false,
      reason:
        outcomeRead.reason === "missing_intent_evidence"
          ? "unverified_candidate"
          : outcomeRead.reason,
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
  return {
    ok: true,
    candidateSha: outcomeRead.evidence.candidateSha,
    commitOutcomeRef,
    verificationEvidenceRef:
      request.verificationEvidenceRef ??
      outcomeRead.evidence.verificationEvidenceRef,
    inspection,
  };
}

async function persistSuccessfulOutcome({
  request,
  state,
  intentState,
  result,
  prepared,
  logRef,
  reconciled = false,
}) {
  let outcomeRef = logRef;
  let candidateSha = result.candidateSha ?? prepared.candidateSha ?? null;

  if (intentState.pendingAction?.kind === "git_commit") {
    const inspection = result.inspection;
    const parent = result.parent ?? request.expectedHead;
    const tree = result.tree ?? inspection.indexTree;
    candidateSha = inspection.headSha;
    const evidence = await loadCommitVerificationEvidence(
      request,
      prepared,
      parent,
      tree,
      inspection,
    );
    if (!evidence.ok) {
      return {
        ok: false,
        reason: "outcome_persist_failed",
        inspection,
        candidateSha,
        state: intentState,
        unfinishedIntent: true,
      };
    }
    const persisted = await persistCommitRecords(
      state,
      intentState.pendingAction.actionId,
      {
        evidence: evidence.evidence,
        candidateSha,
        parent,
        tree,
      },
    );
    if (!persisted.ok) {
      return {
        ok: false,
        reason: "outcome_persist_failed",
        inspection,
        candidateSha,
        state: intentState,
        unfinishedIntent: true,
      };
    }
    outcomeRef = persisted.commitOutcomeRef;
  }

  const outcome = await saveOutcome({
    ...state,
    outcome: {
      actionId: intentState.pendingAction.actionId,
      kind: intentState.pendingAction.kind,
      result: "completed",
      logRef: outcomeRef,
    },
  });
  if (!outcome.ok) {
    return {
      ok: false,
      reason: "outcome_persist_failed",
      inspection: result.inspection,
      candidateSha,
      remoteSha: result.remoteSha,
      state: intentState,
      unfinishedIntent: true,
    };
  }

  let nextState = outcome.state;
  if (candidateSha !== null && intentState.pendingAction.kind === "git_commit") {
    const updated = await updateRun({
      ...state,
      patch: { candidateSha },
    });
    if (updated.ok) {
      nextState = updated.state;
    }
  }

  return {
    ok: true,
    state: nextState,
    candidateSha,
    remoteSha: result.remoteSha,
    commitOutcomeRef:
      intentState.pendingAction.kind === "git_commit" ? outcomeRef : prepared.commitOutcomeRef,
    verificationEvidenceRef: prepared.verificationEvidenceRef,
    reconciled,
  };
}

async function loadCommitVerificationEvidence(
  request,
  prepared,
  parent,
  tree,
  inspection,
) {
  if (request.evidence !== undefined && request.evidence !== null) {
    return { ok: true, evidence: request.evidence };
  }
  if (typeof prepared.verificationEvidenceRef === "string") {
    const loaded = await readGitEvidence(prepared.verificationEvidenceRef);
    if (loaded.ok) {
      return { ok: true, evidence: loaded.evidence };
    }
  }
  return {
    ok: true,
    evidence: {
      workspace: inspection.canonicalRoot,
      branch: inspection.branch,
      headSha: parent,
      contentFingerprint: inspection.contentFingerprint,
      indexTree: tree,
      passed: true,
      failed: 0,
      logRefs: [prepared.verificationEvidenceRef ?? "reconciled-commit"],
    },
  };
}

async function writeRunEvidence(state, fileName, evidence) {
  try {
    await resolveSafeRunFile(state, fileName);
    const located = await resolveSafeRunFile(state, fileName);
    await mkdir(dirname(located.path), { recursive: true });
    const relocated = await resolveSafeRunFile(state, fileName);
    try {
      const handle = await open(relocated.path, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(evidence, null, 2)}\n`, "utf8");
      } finally {
        await handle.close();
      }
      return { ok: true, path: relocated.path };
    } catch (error) {
      if (!(error && typeof error === "object" && error.code === "EEXIST")) {
        throw error;
      }
      const existing = await readGitEvidence(relocated.path);
      if (existing.ok && existing.evidence.hash === evidence.hash) {
        return { ok: true, path: relocated.path };
      }
      return { ok: false, reason: "evidence_exists" };
    }
  } catch {
    return { ok: false, reason: "unsafe_evidence_path" };
  }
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

function operationFor(kind) {
  if (kind === "git_stage") {
    return "stage";
  }
  if (kind === "git_commit") {
    return "commit";
  }
  if (kind === "git_push") {
    return "push";
  }
  return null;
}
