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
  const identity = await requireRunIdentity(request, loaded.state, signal);
  if (!identity.ok) {
    return { ...identity, state: loaded.state };
  }
  if (loaded.unfinishedIntent) {
    const lock = await requireRunLock(request, loaded.state, signal);
    if (!lock.ok) {
      return { ...lock, state: loaded.state };
    }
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
  const identity = await requireRunIdentity(request, loaded.state, signal);
  if (!identity.ok) {
    return { ...identity, state: loaded.state };
  }
  const lock = await requireRunLock(request, loaded.state, signal);
  if (!lock.ok) {
    return { ...lock, state: loaded.state };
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
      planId: loaded.state.planId,
      runId: loaded.state.runId,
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
    planId: state.planId,
    runId: state.runId,
    actionId,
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
    planId: state.planId,
    runId: state.runId,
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
  const auth = await authorizeGitWrite(
    {
      ...request,
      planId: state.planId,
      runId: state.runId,
    },
    operation,
    signal,
  );
  if (!auth.ok) {
    return auth;
  }

  let candidateSha = request.candidateSha ?? null;
  let commitOutcomeRef = null;
  let verificationEvidenceRef = null;
  let verificationEvidenceHash = null;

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
    verificationEvidenceHash = persisted.hash;
    const bound = await bindCheckpointEvidence(request.state, persisted);
    if (!bound.ok) {
      return bound;
    }
  }

  if (request.kind === "git_push") {
    const located = await locatePersistedCandidate(request, state);
    if (!located.ok) {
      return located;
    }
    candidateSha = located.candidateSha;
    commitOutcomeRef = located.commitOutcomeRef;
    verificationEvidenceRef = located.verificationEvidenceRef;
    verificationEvidenceHash = located.verificationEvidenceHash;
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
    verificationEvidenceHash,
  };
}

async function persistVerificationEvidence(state, actionId, evidence) {
  const sealed = sealGitEvidence({
    kind: "verification_evidence",
    planId: state.planId,
    runId: state.runId,
    actionId,
    workspace: evidence.workspace,
    branch: evidence.branch,
    headSha: evidence.headSha,
    contentFingerprint: evidence.contentFingerprint,
    indexTree: evidence.indexTree,
    passed: evidence.passed,
    failed: evidence.failed,
    logRefs: evidence.logRefs,
  });
  const written = await writeRunEvidence(state, `verify-${actionId}.json`, sealed);
  if (!written.ok) {
    return written;
  }
  return { ...written, hash: sealed.hash };
}

async function bindCheckpointEvidence(state, persisted) {
  const loaded = await loadRun(state);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.unfinishedIntent) {
    return {
      ok: false,
      reason: "unfinished_intent",
      state: loaded.state,
      unfinishedIntent: true,
    };
  }
  return updateRun({
    ...state,
    patch: {
      testEvidence: {
        logRef: persisted.path,
        hash: persisted.hash,
        passed: 1,
        failed: 0,
      },
    },
  });
}

async function locatePersistedCandidate(request, state) {
  if (
    request.commitOutcomeRef !== undefined ||
    request.verificationEvidenceRef !== undefined
  ) {
    const lastCommit = [...state.history]
      .reverse()
      .find(
        (entry) =>
          entry.kind === "git_commit" && entry.actionStatus === "outcome",
      );
    if (
      request.commitOutcomeRef !== undefined &&
      request.commitOutcomeRef !== lastCommit?.logRef
    ) {
      return { ok: false, reason: "unverified_candidate" };
    }
  }
  const lastCommit = [...state.history]
    .reverse()
    .find(
      (entry) => entry.kind === "git_commit" && entry.actionStatus === "outcome",
    );
  const commitOutcomeRef = lastCommit?.logRef ?? null;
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
  const checkpoint = state.testEvidence;
  if (
    checkpoint === null ||
    checkpoint.logRef !== outcomeRead.evidence.verificationEvidenceRef ||
    checkpoint.hash !== outcomeRead.evidence.verificationEvidenceHash
  ) {
    return { ok: false, reason: "unverified_candidate" };
  }
  return {
    ok: true,
    candidateSha: outcomeRead.evidence.candidateSha,
    commitOutcomeRef,
    verificationEvidenceRef: checkpoint.logRef,
    verificationEvidenceHash: checkpoint.hash,
  };
}

export async function verifyPersistedCandidate(request, signal) {
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  const state = loaded.state;
  const located = await locatePersistedCandidate(request, state);
  if (!located.ok) {
    return located;
  }
  const outcomeRead = await readGitEvidence(located.commitOutcomeRef);
  if (!outcomeRead.ok) {
    return { ok: false, reason: "unverified_candidate" };
  }
  const outcome = outcomeRead.evidence;
  if (
    outcome.kind !== "git_commit_outcome" ||
    outcome.planId !== state.planId ||
    outcome.runId !== state.runId ||
    outcome.candidateSha !== located.candidateSha ||
    outcome.candidateSha !== state.candidateSha ||
    outcome.verificationEvidenceRef !== located.verificationEvidenceRef ||
    outcome.verificationEvidenceHash !== located.verificationEvidenceHash ||
    typeof outcome.parent !== "string" ||
    typeof outcome.tree !== "string"
  ) {
    return { ok: false, reason: "unverified_candidate" };
  }
  const inspection = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  if (inspection.headSha !== outcome.candidateSha) {
    return { ok: false, reason: "candidate_mismatch" };
  }
  if (
    inspection.canonicalRoot !== outcome.workspace ||
    inspection.branch !== outcome.branch ||
    inspection.indexTree !== outcome.tree
  ) {
    return { ok: false, reason: "unverified_candidate" };
  }
  const verification = await readGitEvidence(located.verificationEvidenceRef);
  if (!verification.ok) {
    return { ok: false, reason: "unverified_candidate" };
  }
  const evidence = verification.evidence;
  if (
    evidence.kind !== "verification_evidence" ||
    evidence.planId !== state.planId ||
    evidence.runId !== state.runId ||
    evidence.hash !== located.verificationEvidenceHash ||
    evidence.passed !== true ||
    evidence.failed !== 0 ||
    evidence.workspace !== inspection.canonicalRoot ||
    evidence.branch !== inspection.branch ||
    evidence.headSha !== outcome.parent ||
    evidence.indexTree !== outcome.tree ||
    !Array.isArray(evidence.logRefs) ||
    evidence.logRefs.length === 0
  ) {
    return { ok: false, reason: "unverified_candidate" };
  }
  return {
    ok: true,
    candidateSha: outcome.candidateSha,
    hash: evidence.hash,
    evidence,
    inspection,
    commitOutcomeRef: located.commitOutcomeRef,
    verificationEvidenceRef: located.verificationEvidenceRef,
  };
}

async function requireRunIdentity(request, state, signal) {
  const authorization = request.authorization;
  if (
    authorization === null ||
    typeof authorization !== "object" ||
    authorization.granted !== true
  ) {
    return { ok: false, reason: "unauthorized" };
  }
  const inspection = await inspectGit(
    {
      cwd: request.cwd,
      remote: authorization.remote ?? request.remote,
      remoteBranch: authorization.remoteBranch ?? request.remoteBranch,
    },
    signal,
  );
  if (
    state.workspace !== inspection.canonicalRoot ||
    state.branch !== inspection.branch ||
    authorization.workspace !== inspection.canonicalRoot ||
    authorization.branch !== inspection.branch
  ) {
    return { ok: false, reason: "identity_mismatch", inspection };
  }
  return { ok: true, inspection };
}

async function requireRunLock(request, state, signal) {
  const { readWorkspaceLock } = await import("./workspace-lock.mjs");
  const { resolveWorkspaceIdentity } = await import("./git-workspace.mjs");
  const identity = await resolveWorkspaceIdentity(
    request.cwd,
    signal ?? new AbortController().signal,
  );
  const lock = await readWorkspaceLock({ cwd: request.cwd }, signal);
  if (
    typeof request.lockOwnerToken !== "string" ||
    !lock.ok ||
    lock.lock.ownerToken !== request.lockOwnerToken ||
    lock.lock.workspace !== identity.canonicalRoot ||
    lock.lock.planId !== state.planId ||
    lock.lock.runId !== state.runId ||
    (state.workspace !== null && lock.lock.workspace !== state.workspace)
  ) {
    return { ok: false, reason: "lock_required" };
  }
  return { ok: true };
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
      state,
      intentState,
      prepared,
      parent,
      tree,
      inspection,
    );
    if (!evidence.ok) {
      return {
        ok: false,
        reason: "blocked",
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
      candidateSha:
        intentState.pendingAction.kind === "git_commit" ? candidateSha : undefined,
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

  return {
    ok: true,
    state: outcome.state,
    candidateSha,
    remoteSha: result.remoteSha,
    commitOutcomeRef:
      intentState.pendingAction.kind === "git_commit" ? outcomeRef : prepared.commitOutcomeRef,
    verificationEvidenceRef: prepared.verificationEvidenceRef,
    reconciled,
  };
}

async function loadCommitVerificationEvidence(
  state,
  intentState,
  prepared,
  parent,
  tree,
  inspection,
) {
  const loadedState = await loadRun(state);
  if (!loadedState.ok) {
    return { ok: false, reason: "blocked" };
  }
  const checkpoint = loadedState.state.testEvidence;
  const evidenceRef =
    prepared.verificationEvidenceRef ?? checkpoint?.logRef ?? null;
  if (
    checkpoint === null ||
    typeof checkpoint.logRef !== "string" ||
    typeof checkpoint.hash !== "string" ||
    evidenceRef !== checkpoint.logRef
  ) {
    return { ok: false, reason: "blocked" };
  }
  const loaded = await readGitEvidence(evidenceRef);
  if (!loaded.ok) {
    return { ok: false, reason: "blocked" };
  }
  const evidence = loaded.evidence;
  if (
    evidence.kind !== "verification_evidence" ||
    evidence.planId !== loadedState.state.planId ||
    evidence.runId !== loadedState.state.runId ||
    evidence.actionId !== intentState.pendingAction.actionId ||
    evidence.hash !== checkpoint.hash ||
    evidence.passed !== true ||
    evidence.failed !== 0 ||
    evidence.workspace !== inspection.canonicalRoot ||
    evidence.branch !== inspection.branch ||
    evidence.headSha !== parent ||
    evidence.indexTree !== tree ||
    !Array.isArray(evidence.logRefs) ||
    evidence.logRefs.length === 0
  ) {
    return { ok: false, reason: "blocked" };
  }
  return { ok: true, evidence };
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
