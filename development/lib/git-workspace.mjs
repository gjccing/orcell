import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import * as runFiles from "./run-files.mjs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { runProcess, throwIfAborted } from "./process.mjs";

const EVIDENCE_SCHEMA_VERSION = 1;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const GIT_SAFE_PREFIX = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
];
const FORBIDDEN_GIT = new Set([
  "checkout",
  "reset",
  "stash",
  "clean",
  "rebase",
  "merge",
]);
const PROTECTED_PATH =
  /(^|\/)(\.workflow|\.git|node_modules)(\/|$)|(^|\/)\.env($|\.)|(^|\/)(id_rsa|credentials|secret)/i;
const PATHSPEC_MAGIC = /^:/;

export async function resolveWorkspaceIdentity(cwd, signal) {
  throwIfAborted(signal);
  const start = requireAbsolute(cwd, "cwd");
  const top = await gitOutput(start, ["rev-parse", "--show-toplevel"], signal);
  const canonicalRoot = await realpath(top);
  const gitDirRaw = await gitOutput(
    canonicalRoot,
    ["rev-parse", "--git-common-dir"],
    signal,
  );
  const gitDir = isAbsolute(gitDirRaw)
    ? gitDirRaw
    : resolve(canonicalRoot, gitDirRaw);
  return {
    canonicalRoot,
    gitDir: await realpath(gitDir),
  };
}

export async function fingerprintWorkspace(cwd, signal) {
  const identity = await resolveWorkspaceIdentity(cwd, signal);
  const root = identity.canonicalRoot;
  const stagedDiff = await gitOutput(
    root,
    ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv"],
    signal,
  );
  const unstagedDiff = await gitOutput(
    root,
    ["diff", "--binary", "--no-ext-diff", "--no-textconv"],
    signal,
  );
  const indexTree = await gitOutput(root, ["write-tree"], signal);
  const changes = await readChanges(root, signal);
  const untracked = [];
  for (const path of changes.untracked) {
    untracked.push(`${path}\0${await hashPath(join(root, path))}`);
  }
  const hash = createHash("sha256");
  hash.update(`index:${indexTree}\n`);
  hash.update(`staged:${stagedDiff}\n`);
  hash.update(`unstaged:${unstagedDiff}\n`);
  hash.update(`untracked:${untracked.join("\n")}\n`);
  return {
    fingerprint: hash.digest("hex"),
    indexTree,
    ...changes,
  };
}

export async function fingerprintRecoveryWorkspace(request, signal) {
  const identity = await resolveWorkspaceIdentity(request.cwd, signal);
  const root = identity.canonicalRoot;
  const exclude = recoveryExcludePath(root, request.stateDirectory);
  const pathspec = exclude === null ? [] : [".", `:(exclude)${exclude}`, `:(exclude)${exclude}/**`];
  const stagedDiff = await gitOutput(
    root,
    ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--", ...pathspec],
    signal,
  );
  const unstagedDiff = await gitOutput(
    root,
    ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--", ...pathspec],
    signal,
  );
  const indexTree = await gitOutput(root, ["write-tree"], signal);
  const changes = await readChanges(root, signal);
  const untracked = [];
  for (const path of changes.untracked) {
    if (exclude !== null && isInsideRelative(path, exclude)) {
      continue;
    }
    untracked.push(`${path}\0${await hashPath(join(root, path))}`);
  }
  const hash = createHash("sha256");
  hash.update(`index:${indexTree}\n`);
  hash.update(`staged:${stagedDiff}\n`);
  hash.update(`unstaged:${unstagedDiff}\n`);
  hash.update(`untracked:${untracked.join("\n")}\n`);
  return {
    fingerprint: hash.digest("hex"),
    indexTree,
    staged: changes.staged,
    unstaged: changes.unstaged,
    untracked: changes.untracked.filter(
      (path) => exclude === null || !isInsideRelative(path, exclude),
    ),
  };
}

export async function hashWorkingFiles(cwd, files, signal) {
  const hashes = {};
  for (const file of files) {
    hashes[file] = await hashWorkingFile(cwd, file, signal);
  }
  return hashes;
}

export async function hashIndexFiles(cwd, files, signal) {
  const hashes = {};
  for (const file of files) {
    hashes[file] = await hashIndexFile(cwd, file, signal);
  }
  return hashes;
}

export async function inspectGit(request, signal) {
  throwIfAborted(signal);
  const identity = await resolveWorkspaceIdentity(request.cwd, signal);
  const branch = await readBranch(identity.canonicalRoot, signal);
  const headSha = await readHead(identity.canonicalRoot, signal);
  const remote = await readRemoteSha(
    identity.canonicalRoot,
    request.remote ?? "origin",
    request.remoteBranch ?? branch,
    signal,
  );
  const content = await fingerprintWorkspace(identity.canonicalRoot, signal);
  return {
    ok: remote.ok,
    reason: remote.ok ? undefined : remote.reason,
    ...identity,
    branch,
    detached: branch === null,
    headSha,
    remoteSha: remote.sha,
    remoteQuery: remote.ok ? "ok" : "failed",
    staged: content.staged,
    unstaged: content.unstaged,
    untracked: content.untracked,
    contentFingerprint: content.fingerprint,
    indexTree: content.indexTree,
    clean:
      content.staged.length === 0 &&
      content.unstaged.length === 0 &&
      content.untracked.length === 0,
  };
}

export async function assertInitialBaseline(request, signal) {
  const inspection = await inspectGit(request, signal);
  if (inspection.remoteQuery === "failed") {
    return blocked("remote_unavailable", inspection);
  }
  if (inspection.detached) {
    return blocked("detached_head", inspection);
  }
  if (inspection.branch !== request.branch) {
    return blocked("branch_mismatch", inspection);
  }
  if (inspection.headSha !== request.baseSha) {
    return blocked("base_mismatch", inspection);
  }
  if (
    request.remoteSha !== undefined &&
    inspection.remoteSha !== request.remoteSha
  ) {
    return blocked("remote_mismatch", inspection);
  }
  if (!inspection.clean) {
    return blocked("dirty_workspace", inspection);
  }
  return { ok: true, inspection };
}

export async function compareResumeEvidence(request, signal) {
  const inspection = await inspectGit(request, signal);
  if (inspection.remoteQuery === "failed") {
    return blocked("remote_unavailable", inspection);
  }
  const expected = request.evidence ?? {};
  if (expected.branch !== undefined && inspection.branch !== expected.branch) {
    return blocked("branch_mismatch", inspection);
  }
  if (expected.headSha !== undefined && inspection.headSha !== expected.headSha) {
    return blocked("head_mismatch", inspection);
  }
  if (
    expected.remoteSha !== undefined &&
    inspection.remoteSha !== expected.remoteSha
  ) {
    return blocked("remote_mismatch", inspection);
  }
  if (
    expected.contentFingerprint !== undefined &&
    inspection.contentFingerprint !== expected.contentFingerprint
  ) {
    return blocked("content_mismatch", inspection);
  }
  if (
    expected.staged !== undefined &&
    !sameList(inspection.staged, expected.staged)
  ) {
    return blocked("worktree_mismatch", inspection);
  }
  if (
    expected.unstaged !== undefined &&
    !sameList(inspection.unstaged, expected.unstaged)
  ) {
    return blocked("worktree_mismatch", inspection);
  }
  if (
    expected.untracked !== undefined &&
    !sameList(inspection.untracked, expected.untracked)
  ) {
    return blocked("worktree_mismatch", inspection);
  }
  return { ok: true, inspection };
}

export async function stageAuthorizedFiles(request, signal) {
  const auth = await authorizeWrite(request, "stage", signal);
  if (!auth.ok) {
    return auth;
  }
  const files = await requireAllowedFiles(
    auth.inspection.canonicalRoot,
    request.files,
    request.authorization.allowedFiles,
  );
  if (!files.ok) {
    return files;
  }
  if (auth.inspection.staged.some((path) => !files.paths.includes(path))) {
    return blocked("preexisting_staged", auth.inspection);
  }
  const toAdd = [];
  for (const path of files.paths) {
    if (auth.inspection.staged.includes(path)) {
      continue;
    }
    toAdd.push(path);
  }
  if (toAdd.length > 0) {
    await gitOk(
      auth.inspection.canonicalRoot,
      ["--literal-pathspecs", "add", "--", ...toAdd],
      signal,
      false,
    );
  }
  const inspection = await inspectGit(request, signal);
  if (!sameList(inspection.staged, files.paths)) {
    return blocked("unauthorized_path", inspection);
  }
  return { ok: true, inspection, staged: files.paths };
}

export async function commitAuthorized(request, signal) {
  const auth = await authorizeWrite(request, "commit", signal);
  if (!auth.ok) {
    return auth;
  }
  if (typeof request.message !== "string" || request.message.trim() === "") {
    return blocked("invalid_commit", auth.inspection);
  }
  const evidenceCheck = verifyCommitEvidence(request.evidence, auth.inspection);
  if (!evidenceCheck.ok) {
    return evidenceCheck;
  }
  if (auth.inspection.staged.length === 0) {
    return blocked("nothing_to_commit", auth.inspection);
  }
  if (auth.inspection.unstaged.length > 0 || auth.inspection.untracked.length > 0) {
    return blocked("dirty_workspace", auth.inspection);
  }
  for (const path of auth.inspection.staged) {
    if (
      !request.authorization.allowedFiles.includes(path) ||
      isProtectedPath(path)
    ) {
      return blocked("unauthorized_path", auth.inspection);
    }
  }

  const expectedTree = auth.inspection.indexTree;
  const expectedParent = request.expectedHead;
  await gitOk(
    auth.inspection.canonicalRoot,
    ["-c", "commit.gpgsign=false", "commit", "-m", request.message],
    signal,
    false,
  );
  const inspection = await inspectGit(request, signal);
  const verified = await verifyCreatedCommit(
    inspection.canonicalRoot,
    inspection.headSha,
    expectedParent,
    expectedTree,
    signal,
  );
  if (!verified.ok) {
    return blocked(verified.reason, inspection);
  }
  return {
    ok: true,
    inspection,
    candidateSha: inspection.headSha,
    tree: expectedTree,
    parent: expectedParent,
  };
}

export async function pushAuthorized(request, signal) {
  const auth = await authorizeWrite(request, "push", signal);
  if (!auth.ok) {
    return auth;
  }
  if (auth.inspection.remoteQuery === "failed") {
    return blocked("remote_unavailable", auth.inspection);
  }
  const persisted = await confirmPersistedCandidate(request, auth.inspection, signal);
  if (!persisted.ok) {
    return persisted;
  }
  if (
    request.candidateSha !== undefined &&
    request.candidateSha !== persisted.candidateSha
  ) {
    return blocked("candidate_mismatch", auth.inspection);
  }
  if (auth.inspection.headSha !== persisted.candidateSha) {
    return blocked("candidate_mismatch", auth.inspection);
  }
  if (
    !Object.prototype.hasOwnProperty.call(request, "expectedRemoteSha") ||
    auth.inspection.remoteSha !== request.expectedRemoteSha
  ) {
    return blocked("remote_mismatch", auth.inspection);
  }
  const remoteName = request.authorization.remote;
  const remoteBranch = request.authorization.remoteBranch;
  await gitOk(
    auth.inspection.canonicalRoot,
    ["push", remoteName, `${persisted.candidateSha}:refs/heads/${remoteBranch}`],
    signal,
    false,
  );
  const pushed = await readRemoteSha(
    auth.inspection.canonicalRoot,
    remoteName,
    remoteBranch,
    signal,
  );
  if (!pushed.ok) {
    return blocked("remote_unavailable", await inspectGit(request, signal));
  }
  if (pushed.sha !== persisted.candidateSha) {
    return blocked("remote_mismatch", {
      ...(await inspectGit(request, signal)),
      remoteSha: pushed.sha,
    });
  }
  return {
    ok: true,
    inspection: await inspectGit(request, signal),
    remoteSha: pushed.sha,
    candidateSha: persisted.candidateSha,
  };
}

export async function reconcileGitWrite(request, signal) {
  const inspection = await inspectGit(request, signal);
  const pending = request.pendingAction;
  const intent = request.intentEvidence;
  if (pending === null || pending.status !== "intent") {
    return { ok: true, status: "no_pending_write", inspection };
  }
  const checkedIntent = verifyIntentEvidence(intent, pending);
  if (!checkedIntent.ok) {
    return blocked(checkedIntent.reason, inspection);
  }
  if (
    inspection.canonicalRoot !== intent.workspace ||
    inspection.branch !== intent.branch ||
    (request.planId !== undefined && intent.planId !== request.planId) ||
    (request.runId !== undefined && intent.runId !== request.runId)
  ) {
    return blocked("identity_mismatch", inspection);
  }
  if (inspection.remoteQuery === "failed") {
    return blocked("remote_unavailable", inspection);
  }
  if (!sameRemoteIdentity(inspection, intent, request)) {
    return blocked("remote_mismatch", inspection);
  }

  if (pending.kind === "git_stage") {
    const files = intent.files ?? [];
    const indexHashes = await hashIndexFiles(
      inspection.canonicalRoot,
      files,
      signal,
    );
    if (
      inspection.headSha === intent.expectedHead &&
      sameList(inspection.staged, files) &&
      sameHashes(indexHashes, intent.fileHashes)
    ) {
      return { ok: true, status: "completed_unrecorded", inspection };
    }
    if (matchesPreOperationEvidence(inspection, intent)) {
      return { ok: true, status: "not_started", inspection };
    }
    return blocked("ambiguous_stage", inspection);
  }

  if (pending.kind === "git_commit") {
    if (matchesPreOperationEvidence(inspection, intent)) {
      return { ok: true, status: "not_started", inspection };
    }
    if (inspection.headSha === intent.expectedHead) {
      return blocked("ambiguous_commit", inspection);
    }
    const verified = await verifyCreatedCommit(
      inspection.canonicalRoot,
      inspection.headSha,
      intent.expectedHead,
      intent.expectedTree,
      signal,
    );
    if (verified.ok && inspection.clean) {
      return {
        ok: true,
        status: "completed_unrecorded",
        inspection,
        candidateSha: inspection.headSha,
        parent: intent.expectedHead,
        tree: intent.expectedTree,
      };
    }
    return blocked("ambiguous_commit", inspection);
  }

  if (pending.kind === "git_push") {
    if (inspection.remoteSha === intent.candidateSha) {
      if (inspection.headSha !== intent.candidateSha) {
        return blocked("ambiguous_push", inspection);
      }
      return {
        ok: true,
        status: "completed_unrecorded",
        inspection,
        candidateSha: intent.candidateSha,
        remoteSha: inspection.remoteSha,
      };
    }
    if (
      inspection.remoteSha === intent.expectedRemoteSha &&
      matchesPreOperationEvidence(inspection, intent)
    ) {
      return { ok: true, status: "not_started", inspection };
    }
    return blocked("ambiguous_push", inspection);
  }

  return blocked("unknown_pending_action", inspection);
}

export function verifyCommitEvidence(evidence, inspection) {
  if (
    evidence === null ||
    typeof evidence !== "object" ||
    evidence.passed !== true ||
    evidence.failed !== 0 ||
    evidence.workspace !== inspection.canonicalRoot ||
    evidence.branch !== inspection.branch ||
    evidence.headSha !== inspection.headSha ||
    typeof evidence.contentFingerprint !== "string" ||
    evidence.contentFingerprint !== inspection.contentFingerprint ||
    typeof evidence.indexTree !== "string" ||
    evidence.indexTree !== inspection.indexTree ||
    !Array.isArray(evidence.logRefs) ||
    evidence.logRefs.length === 0
  ) {
    return blocked("evidence_mismatch", inspection);
  }
  return { ok: true };
}

export async function authorizeGitWrite(request, operation, signal) {
  return authorizeWrite(request, operation, signal);
}

export function sealGitEvidence(payload) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Git evidence payload must be an object");
  }
  const sealed = { ...payload, schemaVersion: EVIDENCE_SCHEMA_VERSION };
  delete sealed.hash;
  sealed.hash = hashEvidence(sealed);
  return sealed;
}

export async function readGitEvidence(path) {
  if (typeof path !== "string" || path.trim() === "" || !isAbsolute(path)) {
    return { ok: false, reason: "missing_intent_evidence" };
  }
  try {
    const stats = await runFiles.lstat(path);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      return { ok: false, reason: "unsafe_evidence_path" };
    }
    const real = await runFiles.realpath(path);
    const parentReal = await runFiles.realpath(dirname(path));
    if (real !== join(parentReal, basename(path))) {
      return { ok: false, reason: "unsafe_evidence_path" };
    }
    const value = JSON.parse(await runFiles.readFile(path, "utf8"));
    const checked = verifySealedEvidence(value);
    if (!checked.ok) {
      return checked;
    }
    return { ok: true, evidence: checked.evidence, path: real };
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { ok: false, reason: "missing_intent_evidence" };
    }
    return { ok: false, reason: "invalid_evidence" };
  }
}

export function verifySealedEvidence(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "invalid_evidence" };
  }
  if (value.schemaVersion !== EVIDENCE_SCHEMA_VERSION) {
    return { ok: false, reason: "invalid_evidence" };
  }
  if (typeof value.hash !== "string" || !HASH_PATTERN.test(value.hash)) {
    return { ok: false, reason: "invalid_evidence" };
  }
  const expected = hashEvidence(value);
  if (expected !== value.hash) {
    return { ok: false, reason: "evidence_tampered" };
  }
  return { ok: true, evidence: value };
}

export function verifyIntentEvidence(intent, pending) {
  const checked = verifySealedEvidence(intent);
  if (!checked.ok) {
    return checked;
  }
  if (
    intent.kind !== "git_intent" ||
    typeof intent.actionId !== "string" ||
    intent.actionId !== pending.actionId ||
    intent.operation !== pending.kind ||
    typeof intent.planId !== "string" ||
    typeof intent.runId !== "string" ||
    typeof intent.workspace !== "string" ||
    typeof intent.branch !== "string" ||
    typeof intent.expectedHead !== "string" ||
    !SHA_PATTERN.test(intent.expectedHead) ||
    typeof intent.contentFingerprint !== "string" ||
    !HASH_PATTERN.test(intent.contentFingerprint) ||
    typeof intent.expectedTree !== "string" ||
    !SHA_PATTERN.test(intent.expectedTree) ||
    !Array.isArray(intent.files) ||
    intent.fileHashes === null ||
    typeof intent.fileHashes !== "object" ||
    Array.isArray(intent.fileHashes) ||
    !Array.isArray(intent.staged) ||
    !Array.isArray(intent.unstaged) ||
    !Array.isArray(intent.untracked)
  ) {
    return { ok: false, reason: "invalid_evidence" };
  }
  return { ok: true, evidence: intent };
}

async function confirmPersistedCandidate(request, inspection, signal) {
  const { loadRun } = await import("./run-state.mjs");
  if (request.state === undefined || request.state === null) {
    return blocked("unverified_candidate", inspection);
  }
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return blocked("unverified_candidate", inspection);
  }
  const lastCommit = [...loaded.state.history]
    .reverse()
    .find(
      (entry) => entry.kind === "git_commit" && entry.actionStatus === "outcome",
    );
  if (
    lastCommit === undefined ||
    typeof lastCommit.logRef !== "string" ||
    lastCommit.logRef.trim() === ""
  ) {
    return blocked("unverified_candidate", inspection);
  }
  if (
    request.commitOutcomeRef !== undefined &&
    request.commitOutcomeRef !== lastCommit.logRef
  ) {
    return blocked("unverified_candidate", inspection);
  }
  const checkpoint = loaded.state.testEvidence;
  if (
    checkpoint === null ||
    typeof checkpoint.logRef !== "string" ||
    typeof checkpoint.hash !== "string" ||
    !HASH_PATTERN.test(checkpoint.hash)
  ) {
    return blocked("unverified_candidate", inspection);
  }
  const outcomeRead = await readGitEvidence(lastCommit.logRef);
  if (!outcomeRead.ok) {
    return blocked(
      outcomeRead.reason === "missing_intent_evidence"
        ? "unverified_candidate"
        : outcomeRead.reason,
      inspection,
    );
  }
  const outcome = outcomeRead.evidence;
  if (
    outcome.kind !== "git_commit_outcome" ||
    outcome.planId !== loaded.state.planId ||
    outcome.runId !== loaded.state.runId ||
    outcome.actionId !== lastCommit.actionId ||
    typeof outcome.candidateSha !== "string" ||
    !SHA_PATTERN.test(outcome.candidateSha) ||
    typeof outcome.parent !== "string" ||
    !SHA_PATTERN.test(outcome.parent) ||
    typeof outcome.tree !== "string" ||
    !SHA_PATTERN.test(outcome.tree) ||
    typeof outcome.verificationEvidenceRef !== "string" ||
    typeof outcome.verificationEvidenceHash !== "string" ||
    !HASH_PATTERN.test(outcome.verificationEvidenceHash)
  ) {
    return blocked("unverified_candidate", inspection);
  }
  if (
    outcome.workspace !== inspection.canonicalRoot ||
    outcome.branch !== inspection.branch ||
    loaded.state.candidateSha !== outcome.candidateSha ||
    checkpoint.logRef !== outcome.verificationEvidenceRef ||
    checkpoint.hash !== outcome.verificationEvidenceHash
  ) {
    return blocked("identity_mismatch", inspection);
  }
  if (
    request.verificationEvidenceRef !== undefined &&
    request.verificationEvidenceRef !== checkpoint.logRef
  ) {
    return blocked("unverified_candidate", inspection);
  }
  const evidenceRead = await readGitEvidence(checkpoint.logRef);
  if (!evidenceRead.ok) {
    return blocked(
      evidenceRead.reason === "missing_intent_evidence"
        ? "unverified_candidate"
        : evidenceRead.reason,
      inspection,
    );
  }
  const evidence = evidenceRead.evidence;
  if (
    evidence.kind !== "verification_evidence" ||
    evidence.planId !== loaded.state.planId ||
    evidence.runId !== loaded.state.runId ||
    evidence.actionId !== lastCommit.actionId ||
    evidence.hash !== checkpoint.hash ||
    evidence.hash !== outcome.verificationEvidenceHash ||
    evidence.passed !== true ||
    evidence.failed !== 0 ||
    evidence.workspace !== inspection.canonicalRoot ||
    evidence.branch !== inspection.branch ||
    evidence.headSha !== outcome.parent ||
    evidence.indexTree !== outcome.tree ||
    !Array.isArray(evidence.logRefs) ||
    evidence.logRefs.length === 0
  ) {
    return blocked("unverified_candidate", inspection);
  }
  const verified = await verifyCreatedCommit(
    inspection.canonicalRoot,
    outcome.candidateSha,
    outcome.parent,
    outcome.tree,
    signal,
  );
  if (!verified.ok) {
    return blocked("unverified_candidate", inspection);
  }
  return {
    ok: true,
    candidateSha: outcome.candidateSha,
    parent: outcome.parent,
    tree: outcome.tree,
    outcome,
    evidence,
  };
}

function matchesPreOperationEvidence(inspection, intent) {
  return (
    inspection.canonicalRoot === intent.workspace &&
    inspection.branch === intent.branch &&
    inspection.headSha === intent.expectedHead &&
    inspection.remoteSha === intent.expectedRemoteSha &&
    inspection.contentFingerprint === intent.contentFingerprint &&
    inspection.indexTree === intent.expectedTree &&
    sameList(inspection.staged, intent.staged) &&
    sameList(inspection.unstaged, intent.unstaged) &&
    sameList(inspection.untracked, intent.untracked)
  );
}

function sameRemoteIdentity(inspection, intent, request) {
  const remote = request.remote ?? intent.remote ?? null;
  const remoteBranch = request.remoteBranch ?? intent.remoteBranch ?? null;
  if (intent.remote !== undefined && intent.remote !== null && remote !== intent.remote) {
    return false;
  }
  if (
    intent.remoteBranch !== undefined &&
    intent.remoteBranch !== null &&
    remoteBranch !== intent.remoteBranch
  ) {
    return false;
  }
  return inspection.remoteQuery === "ok";
}

function hashEvidence(value) {
  const payload = { ...value };
  delete payload.hash;
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortValue(value[key]);
    }
    return sorted;
  }
  return value;
}

async function authorizeWrite(request, operation, signal) {
  const authorization = request.authorization;
  if (
    authorization === null ||
    typeof authorization !== "object" ||
    authorization.granted !== true ||
    !Array.isArray(authorization.operations) ||
    !authorization.operations.includes(operation)
  ) {
    return blocked("unauthorized");
  }
  if (typeof request.lockOwnerToken !== "string" || request.lockOwnerToken.trim() === "") {
    return blocked("lock_required");
  }
  if (typeof request.planId !== "string" || request.planId.trim() === "") {
    return blocked("lock_required");
  }
  if (typeof request.runId !== "string" || request.runId.trim() === "") {
    return blocked("lock_required");
  }
  if (typeof request.expectedHead !== "string" || !SHA_PATTERN.test(request.expectedHead)) {
    return blocked("expected_head_required");
  }
  const { readWorkspaceLock } = await import("./workspace-lock.mjs");
  const lock = await readWorkspaceLock({ cwd: request.cwd }, signal);
  const inspection = await inspectGit(
    {
      cwd: request.cwd,
      remote: authorization.remote,
      remoteBranch: authorization.remoteBranch,
    },
    signal,
  );
  if (
    !lock.ok ||
    lock.lock.ownerToken !== request.lockOwnerToken ||
    lock.lock.workspace !== inspection.canonicalRoot ||
    lock.lock.planId !== request.planId ||
    lock.lock.runId !== request.runId
  ) {
    return blocked("lock_required", inspection);
  }
  if (inspection.remoteQuery === "failed" && operation === "push") {
    return blocked("remote_unavailable", inspection);
  }
  if (inspection.canonicalRoot !== authorization.workspace) {
    return blocked("workspace_mismatch", inspection);
  }
  if (inspection.detached || inspection.branch !== authorization.branch) {
    return blocked("branch_mismatch", inspection);
  }
  if (request.state !== undefined && request.state !== null) {
    const { loadRun } = await import("./run-state.mjs");
    const loaded = await loadRun(request.state);
    if (
      !loaded.ok ||
      loaded.state.workspace !== inspection.canonicalRoot ||
      loaded.state.branch !== inspection.branch ||
      loaded.state.planId !== request.planId ||
      loaded.state.runId !== request.runId
    ) {
      return blocked("identity_mismatch", inspection);
    }
  }
  if (inspection.headSha !== request.expectedHead) {
    return blocked("head_mismatch", inspection);
  }
  return { ok: true, inspection };
}

async function requireAllowedFiles(root, files, allowedFiles) {
  if (!Array.isArray(files) || files.length === 0 || !Array.isArray(allowedFiles)) {
    return blocked("unauthorized_path");
  }
  const paths = [];
  for (const file of files) {
    if (
      typeof file !== "string" ||
      file.trim() === "" ||
      file.startsWith("/") ||
      file.includes("..") ||
      file.startsWith(":") ||
      PATHSPEC_MAGIC.test(file) ||
      !allowedFiles.includes(file) ||
      isProtectedPath(file)
    ) {
      return blocked("unauthorized_path");
    }
    try {
      const stats = await lstat(join(root, file));
      if (stats.isDirectory()) {
        return blocked("unauthorized_path");
      }
    } catch (error) {
      if (!(error && typeof error === "object" && error.code === "ENOENT")) {
        return blocked("unauthorized_path");
      }
    }
    paths.push(file);
  }
  return { ok: true, paths };
}

async function verifyCreatedCommit(cwd, sha, parent, tree, signal) {
  const parentResult = await runGit(cwd, ["rev-parse", `${sha}^`], signal, true);
  const treeResult = await runGit(cwd, ["rev-parse", `${sha}^{tree}`], signal, true);
  if (!parentResult.ok || !treeResult.ok) {
    return { ok: false, reason: "commit_unreadable" };
  }
  const actualParent = parentResult.stdout.replace(/\n$/, "");
  const actualTree = treeResult.stdout.replace(/\n$/, "");
  if (actualParent !== parent) {
    return { ok: false, reason: "parent_mismatch" };
  }
  if (actualTree !== tree) {
    return { ok: false, reason: "tree_mismatch" };
  }
  return { ok: true };
}

function isProtectedPath(path) {
  return PROTECTED_PATH.test(path.replaceAll("\\", "/"));
}

async function hashWorkingFile(cwd, file, signal) {
  try {
    await lstat(join(cwd, file));
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return "deleted";
    }
    throw error;
  }
  return gitOutput(cwd, ["hash-object", "--", file], signal);
}

async function hashIndexFile(cwd, file, signal) {
  const listed = await gitOutput(
    cwd,
    ["--literal-pathspecs", "ls-files", "-s", "--", file],
    signal,
  );
  if (listed.trim() === "") {
    return "deleted";
  }
  const hash = listed.trim().split(/\s+/)[1] ?? "";
  return SHA_PATTERN.test(hash) ? hash : "deleted";
}

function sameHashes(left, right) {
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  const keys = uniqueSorted([...Object.keys(left), ...Object.keys(right)]);
  return keys.every((key) => left[key] === right[key]);
}

async function hashPath(path) {
  try {
    const stats = await lstat(path);
    if (stats.isDirectory()) {
      return "directory";
    }
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return "missing";
    }
    throw error;
  }
}

async function readBranch(cwd, signal) {
  const result = await runGit(
    cwd,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    signal,
    true,
  );
  if (!result.ok) {
    return null;
  }
  const branch = result.stdout.trim();
  return branch === "HEAD" ? null : branch;
}

async function readHead(cwd, signal) {
  const sha = await gitOutput(cwd, ["rev-parse", "--verify", "HEAD"], signal);
  if (!SHA_PATTERN.test(sha)) {
    throw new Error("Git HEAD is not a commit SHA");
  }
  return sha;
}

async function readRemoteSha(cwd, remote, branch, signal) {
  if (typeof remote !== "string" || remote.trim() === "" || branch === null) {
    return { ok: true, sha: null };
  }
  const result = await runGit(
    cwd,
    ["ls-remote", "--heads", remote, `refs/heads/${branch}`],
    signal,
    true,
  );
  if (!result.ok) {
    return { ok: false, reason: "remote_unavailable", sha: null };
  }
  const line = result.stdout.trim().split("\n")[0] ?? "";
  if (line === "") {
    return { ok: true, sha: null };
  }
  const sha = line.split(/\s+/)[0] ?? "";
  if (!SHA_PATTERN.test(sha)) {
    return { ok: false, reason: "remote_unavailable", sha: null };
  }
  return { ok: true, sha };
}

async function readChanges(cwd, signal) {
  const output = await gitOutput(
    cwd,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    signal,
  );
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const records = output.split("\0").filter((entry) => entry !== "");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (code === "??") {
      untracked.push(path);
      continue;
    }
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      const next = records[index + 1];
      index += 1;
      if (code[0] === "R" || code[0] === "C") {
        staged.push(path);
        if (next !== undefined) {
          staged.push(next);
        }
      }
      if (code[1] === "R" || code[1] === "C") {
        unstaged.push(path);
        if (next !== undefined) {
          unstaged.push(next);
        }
      }
      continue;
    }
    if (code[0] !== " " && code[0] !== "?") {
      staged.push(path);
    }
    if (code[1] !== " " && code[1] !== "?") {
      unstaged.push(path);
    }
  }
  return {
    staged: uniqueSorted(staged),
    unstaged: uniqueSorted(unstaged),
    untracked: uniqueSorted(untracked),
  };
}

async function gitOutput(cwd, args, signal) {
  const result = await runGit(cwd, args, signal, true);
  if (!result.ok) {
    throw new Error(`Git inspection failed: ${args[0]}`);
  }
  return result.stdout.replace(/\n$/, "");
}

async function gitOk(cwd, args, signal, safe) {
  const command = args.find((arg) => !arg.startsWith("-"));
  if (FORBIDDEN_GIT.has(args[0]) || FORBIDDEN_GIT.has(command)) {
    throw new Error("Forbidden git operation");
  }
  const result = await runGit(cwd, args, signal, safe);
  if (!result.ok) {
    throw new Error(`Git operation failed: ${command ?? args[0]}`);
  }
  return result;
}

async function runGit(cwd, args, signal, safe) {
  const prefix = safe ? GIT_SAFE_PREFIX : [];
  const result = await runProcess({
    executable: "git",
    args: [...prefix, "-C", cwd, ...args],
    cwd,
    prompt: null,
    signal: signal ?? new AbortController().signal,
    managed: safe !== true,
  });
  if (!result.ok || result.exitCode !== 0) {
    return { ok: false, stdout: "", stderr: result.stderr ?? "" };
  }
  return result;
}

function requireAbsolute(value, field) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new Error(`Git helper ${field} must be an absolute path`);
  }
  return resolve(value);
}

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

function recoveryExcludePath(root, stateDirectory) {
  if (typeof stateDirectory !== "string" || !isAbsolute(stateDirectory)) {
    throw new Error("Recovery fingerprint requires an absolute state directory");
  }
  const relativePath = relative(root, resolve(stateDirectory)).replaceAll("\\", "/");
  if (
    relativePath === "" ||
    relativePath.startsWith("..") ||
    isAbsolute(relativePath)
  ) {
    return null;
  }
  return relativePath;
}

function isInsideRelative(path, directory) {
  const normalized = path.replaceAll("\\", "/");
  return normalized === directory || normalized.startsWith(`${directory}/`);
}

function sameList(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    uniqueSorted(left).every((value, index) => value === uniqueSorted(right)[index])
  );
}

function blocked(reason, inspection = null) {
  return { ok: false, reason, inspection };
}
