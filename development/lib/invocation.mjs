import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open, readFile, realpath, storedContents } from "./run-files.mjs";
import { join } from "node:path";
import { promisify } from "node:util";
import { verifyAuditReference } from "./audit.mjs";
import { fingerprintRecoveryWorkspace, inspectGit } from "./git-workspace.mjs";
import { isSafeIdentifier } from "./plan.mjs";
import {
  isCursorCompatibleSessionId,
  isCodexSessionId,
} from "./request.mjs";
import {
  loadRun,
  resolveSafeRunFile,
  saveIntent,
  saveOutcome,
  updateRun,
} from "./run-state.mjs";
import { readWorkspaceLock } from "./workspace-lock.mjs";
import { currentClock, decideRecovery } from "./recovery.mjs";

const PROVIDERS = new Set(["cursor", "codex"]);
const INVOCATION_KIND = "agent_invocation";
const execFileAsync = promisify(execFile);

export function hashPrompt(prompt) {
  return createHash("sha256").update(prompt).digest("hex");
}

export function emptyUsage() {
  return {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    cost: null,
  };
}

export function normalizeBudget(value) {
  if (value === null || value === undefined) {
    return {
      remaining: null,
      limit: null,
      maxAttempts: null,
      usedInvocations: 0,
      reserved: 0,
      usage: emptyUsage(),
    };
  }
  if (value.maxAttempts !== undefined || value.usedInvocations !== undefined) {
    return {
      remaining: value.remaining ?? null,
      limit: value.limit ?? null,
      maxAttempts: value.maxAttempts ?? null,
      usedInvocations: value.usedInvocations ?? 0,
      reserved: value.reserved ?? 0,
      usage: value.usage ?? emptyUsage(),
    };
  }
  return {
    remaining: value.remaining ?? null,
    limit: value.limit ?? null,
    maxAttempts: null,
    usedInvocations: 0,
    reserved: 0,
    usage: emptyUsage(),
  };
}

export async function verifyInvocationIdentity(request, signal) {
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
  if (
    loaded.state.workspace !== inspection.canonicalRoot ||
    loaded.state.branch !== inspection.branch
  ) {
    return { ok: false, reason: "identity_mismatch", state: loaded.state };
  }
  const lock = await readWorkspaceLock({ cwd: request.cwd }, signal);
  if (
    typeof request.lockOwnerToken !== "string" ||
    !lock.ok ||
    lock.lock.ownerToken !== request.lockOwnerToken ||
    lock.lock.workspace !== inspection.canonicalRoot ||
    lock.lock.planId !== loaded.state.planId ||
    lock.lock.runId !== loaded.state.runId
  ) {
    return { ok: false, reason: "lock_required", state: loaded.state };
  }
  return { ok: true, state: loaded.state, inspection, lock: lock.lock };
}

export function verifyResumeIdentity(request) {
  if (!PROVIDERS.has(request.provider) || request.provider !== request.sessionProvider) {
    return { ok: false, reason: "provider_mismatch" };
  }
  if (
    typeof request.workspace !== "string" ||
    request.workspace !== request.sessionWorkspace
  ) {
    return { ok: false, reason: "workspace_mismatch" };
  }
  if (request.provider === "cursor" && !isCursorCompatibleSessionId(request.sessionId)) {
    return { ok: false, reason: "session_mismatch" };
  }
  if (request.provider === "codex" && !isCodexSessionId(request.sessionId)) {
    return { ok: false, reason: "session_mismatch" };
  }
  if (request.sessionId !== request.confirmedSessionId) {
    return { ok: false, reason: "session_mismatch" };
  }
  return { ok: true };
}

export async function prepareInvocation(request, signal) {
  const identity = await verifyInvocationIdentity(request, signal);
  if (!identity.ok) {
    return identity;
  }
  if (!PROVIDERS.has(request.provider)) {
    return { ok: false, reason: "invalid_provider", state: identity.state };
  }
  if (identity.state.pendingAction?.status === "intent") {
    return {
      ok: false,
      reason: "unfinished_intent",
      state: identity.state,
      unfinishedIntent: true,
    };
  }

  const budget = normalizeBudget(identity.state.budget);
  if (budget.limit !== null && (budget.remaining ?? 0) <= 0) {
    return {
      ok: false,
      reason: "budget_exhausted",
      state: identity.state,
    };
  }
  if (
    budget.maxAttempts !== null &&
    identity.state.attempts >= budget.maxAttempts
  ) {
    return {
      ok: false,
      reason: "retry_limit",
      state: identity.state,
    };
  }

  if (isRetryInvocation(request, identity.state)) {
    const previousActionId = lastInvocationActionId(identity.state);
    if (previousActionId === null) {
      return {
        ok: false,
        reason: "blocked",
        detail: "evidence_missing",
        state: identity.state,
      };
    }
    const previousEvidence = await loadEnvironmentEvidence(
      request.state,
      previousActionId,
    );
    if (!previousEvidence.ok) {
      return {
        ok: false,
        reason: "blocked",
        detail: previousEvidence.reason,
        state: identity.state,
      };
    }
    const preserved = await assertRecoveryEvidence(
      request,
      identity,
      previousEvidence.evidence,
      previousActionId,
      signal,
    );
    if (!preserved.ok) {
      return preserved;
    }
  }

  const promptRecord = await persistInvocationPrompt(request);
  if (!promptRecord.ok) {
    return promptRecord;
  }
  const evidence = await persistEnvironmentEvidence(request, identity, signal);
  if (!evidence.ok) {
    return evidence;
  }

  const reservedBudget = {
    ...budget,
    remaining:
      budget.remaining === null ? null : Math.max(0, budget.remaining - 1),
    reserved: (budget.reserved ?? 0) + 1,
  };
  const providerChanged =
    identity.state.agent !== null && identity.state.agent !== request.provider;
  const intent = await saveIntent({
    ...request.state,
    attempts: identity.state.attempts + 1,
    budget: reservedBudget,
    agent: request.provider,
    sessionId: providerChanged ? null : identity.state.sessionId,
    intent: {
      actionId: request.actionId,
      kind: INVOCATION_KIND,
      logRef: promptRecord.path,
    },
  });
  if (!intent.ok) {
    return intent;
  }
  return {
    ok: true,
    state: intent.state,
    promptHash: promptRecord.hash,
    promptRef: promptRecord.path,
    budget: reservedBudget,
  };
}

export async function completeInvocation(request, signal) {
  const identity = await verifyInvocationIdentity(request, signal);
  if (!identity.ok) {
    return identity;
  }
  const pending = identity.state.pendingAction;
  if (pending === null || pending.status !== "intent") {
    return {
      ok: false,
      reason: pending?.status === "outcome" ? "duplicate_outcome" : "no_unfinished_intent",
      state: identity.state,
    };
  }
  if (pending.kind !== INVOCATION_KIND) {
    return {
      ok: false,
      reason: "action_mismatch",
      state: identity.state,
      unfinishedIntent: true,
    };
  }
  if (
    typeof request.actionId !== "string" ||
    request.actionId !== pending.actionId ||
    (request.kind !== undefined && request.kind !== pending.kind)
  ) {
    return {
      ok: false,
      reason: "action_mismatch",
      state: identity.state,
      unfinishedIntent: true,
    };
  }
  if (!PROVIDERS.has(request.provider) || request.provider !== identity.state.agent) {
    return {
      ok: false,
      reason: "provider_mismatch",
      state: identity.state,
      unfinishedIntent: true,
    };
  }
  if (identity.state.sessionId !== null) {
    if (request.sessionId !== identity.state.sessionId) {
      return {
        ok: false,
        reason: "session_mismatch",
        state: identity.state,
        unfinishedIntent: true,
      };
    }
  } else if (request.sessionId !== undefined && request.sessionId !== null) {
    if (
      (request.provider === "cursor" && !isCursorCompatibleSessionId(request.sessionId)) ||
      (request.provider === "codex" && !isCodexSessionId(request.sessionId))
    ) {
      return {
        ok: false,
        reason: "session_mismatch",
        state: identity.state,
        unfinishedIntent: true,
      };
    }
  }
  if (request.auditRef === undefined || request.auditRef === null) {
    return {
      ok: false,
      reason: "audit_required",
      state: identity.state,
      unfinishedIntent: true,
    };
  }
  const verified = await verifyAuditReference({
    path: request.auditRef.path,
    hash: request.auditRef.hash,
    invocationId: pending.actionId,
    directory: request.auditDirectory,
  });
  if (!verified.ok) {
    return {
      ok: false,
      reason: verified.reason,
      state: identity.state,
      unfinishedIntent: true,
    };
  }
  if (
    verified.record.invocationId !== pending.actionId ||
    verified.record.provider !== request.provider ||
    !(await sameWorkspace(
      verified.record.workspace,
      identity.inspection.canonicalRoot,
    )) ||
    (identity.state.sessionId !== null &&
      verified.record.sessionId !== identity.state.sessionId) ||
    (request.sessionId !== undefined &&
      request.sessionId !== null &&
      verified.record.sessionId !== request.sessionId)
  ) {
    return {
      ok: false,
      reason: "audit_identity_mismatch",
      state: identity.state,
      unfinishedIntent: true,
    };
  }

  const budget = normalizeBudget(identity.state.budget);
  if ((budget.reserved ?? 0) <= 0) {
    return {
      ok: false,
      reason: "budget_mismatch",
      state: identity.state,
      unfinishedIntent: true,
    };
  }
  const usage = mergeUsage(budget.usage, request.usage);
  const nextBudget = {
    ...budget,
    reserved: Math.max(0, (budget.reserved ?? 0) - 1),
    usedInvocations: (budget.usedInvocations ?? 0) + 1,
    usage,
  };
  const sessionId =
    request.sessionId !== undefined
      ? request.sessionId
      : sessionCompatible(request.provider, identity.state.sessionId)
        ? identity.state.sessionId
        : null;
  const outcome = await saveOutcome({
    ...request.state,
    outcome: {
      actionId: request.actionId,
      kind: pending.kind,
      result: request.result,
      logRef: request.auditRef?.path ?? pending.logRef,
      hash: verified.hash,
      sessionId,
      agent: request.provider,
      budget: nextBudget,
      status: request.status,
      failureReason: request.failureReason,
      resumeAt: request.resumeAt,
    },
  });
  if (!outcome.ok) {
    return outcome;
  }
  return outcome;
}

export async function reconcileInvocation(request, signal) {
  const identity = await verifyInvocationIdentity(request, signal);
  if (!identity.ok) {
    return identity;
  }
  if (identity.state.pendingAction?.status === "intent") {
    return {
      ok: false,
      reason: "unfinished_intent",
      action: "blocked",
      state: identity.state,
      unfinishedIntent: true,
    };
  }
  return {
    ok: true,
    action: "idle",
    state: identity.state,
  };
}

export async function recheckRestart(request, signal) {
  if (typeof request.state?.planHash !== "string") {
    return { ok: false, reason: "invalid_plan_hash" };
  }
  const identity = await verifyInvocationIdentity(request, signal);
  if (!identity.ok) {
    return identity;
  }
  const clock = request.clock ?? currentClock();
  const now = clock.now();
  if (
    identity.state.resumeAt !== null &&
    Date.parse(identity.state.resumeAt) > now
  ) {
    return {
      ok: false,
      reason: "resume_wait",
      state: identity.state,
      resumeAt: identity.state.resumeAt,
    };
  }
  const actionId = lastInvocationActionId(identity.state);
  if (actionId === null) {
    return {
      ok: false,
      reason: "blocked",
      detail: "evidence_missing",
      state: identity.state,
    };
  }
  const evidence = await loadEnvironmentEvidence(request.state, actionId);
  if (!evidence.ok) {
    return {
      ok: false,
      reason: "blocked",
      detail: evidence.reason,
      state: identity.state,
    };
  }
  const preserved = await assertRecoveryEvidence(
    request,
    identity,
    evidence.evidence,
    actionId,
    signal,
  );
  if (!preserved.ok) {
    return preserved;
  }
  const fingerprint = { fingerprint: preserved.fingerprint };
  const budget = normalizeBudget(identity.state.budget);
  if (budget.limit !== null && (budget.remaining ?? 0) <= 0) {
    return { ok: false, reason: "budget_exhausted", state: identity.state };
  }
  if (identity.state.pendingAction?.status === "intent") {
    return {
      ok: false,
      reason: "unfinished_intent",
      action: "blocked",
      state: identity.state,
    };
  }
  return {
    ok: true,
    state: identity.state,
    now,
    inspection: identity.inspection,
    fingerprint: fingerprint.fingerprint,
  };
}

export async function applyRecoveryDecision(request) {
  const decision = decideRecovery(request.recovery);
  if (
    (decision.action === "retry" || decision.action === "wait") &&
    request.recovery?.safeToRetry !== true
  ) {
    return {
      action: "blocked",
      reason: "uncertain_result",
      retryAt: null,
      resumeAt: null,
      waitMs: 0,
      ok: false,
    };
  }
  if (decision.action === "retry" || decision.action === "wait") {
    const rechecked = await recheckRestart(
      request,
      request.signal ?? new AbortController().signal,
    );
    if (!rechecked.ok) {
      return {
        action: "blocked",
        reason: rechecked.reason === "blocked"
          ? rechecked.detail ?? "blocked"
          : rechecked.reason,
        retryAt: null,
        resumeAt: null,
        waitMs: 0,
        ok: false,
        state: rechecked.state ?? request.state,
      };
    }
  }
  if (decision.action === "pause" || decision.action === "blocked") {
    const updated = await updateRun({
      ...request.state,
      patch: {
        status: decision.action === "blocked" ? "blocked" : "paused",
        failureReason: decision.reason,
        resumeAt: decision.resumeAt,
      },
    });
    if (!updated.ok) {
      return {
        ...decision,
        ok: false,
        reason: updated.reason ?? "persist_failed",
        state: updated.state ?? request.state,
      };
    }
    return { ...decision, ok: true, state: updated.state };
  }
  return { ...decision, ok: true };
}

async function persistEnvironmentEvidence(request, identity, signal) {
  if (!isSafeIdentifier(request.actionId)) {
    return { ok: false, reason: "invalid_action" };
  }
  try {
    const file = await resolveSafeRunFile(
      request.state,
      environmentFileName(request.actionId),
    );
    const fingerprint = await fingerprintRecoveryWorkspace(
      {
        cwd: request.cwd,
        stateDirectory: file.directory,
      },
      signal,
    );
    const evidence = {
      planId: identity.state.planId,
      runId: identity.state.runId,
      actionId: request.actionId,
      planHash: identity.state.planHash,
      workspace: identity.inspection.canonicalRoot,
      branch: identity.inspection.branch,
      headSha: identity.inspection.headSha,
      remoteQuery: identity.inspection.remoteQuery,
      remoteSha: identity.inspection.remoteSha,
      fingerprint: fingerprint.fingerprint,
      provider: request.provider,
      sessionId: identity.state.sessionId,
    };
    await writeExclusiveOrMatch(
      file.path,
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
    return { ok: true, evidence };
  } catch {
    return { ok: false, reason: "evidence_persist_failed" };
  }
}

async function assertRecoveryEvidence(
  request,
  identity,
  evidence,
  actionId,
  signal,
) {
  if (
    identity.inspection.remoteQuery === "failed" ||
    evidence.remoteQuery === "failed"
  ) {
    return {
      ok: false,
      reason: "blocked",
      detail: "remote_unavailable",
      state: identity.state,
    };
  }
  if (
    evidence.planId !== identity.state.planId ||
    evidence.runId !== identity.state.runId ||
    evidence.actionId !== actionId ||
    evidence.planHash !== identity.state.planHash ||
    evidence.workspace !== identity.inspection.canonicalRoot ||
    evidence.branch !== identity.inspection.branch ||
    evidence.remoteQuery !== identity.inspection.remoteQuery
  ) {
    return {
      ok: false,
      reason: "blocked",
      detail: "environment_mismatch",
      state: identity.state,
    };
  }
  const file = await resolveSafeRunFile(
    request.state,
    environmentFileName(actionId),
  );
  const fingerprint = await fingerprintRecoveryWorkspace(
    {
      cwd: request.cwd,
      stateDirectory: file.directory,
    },
    signal,
  );
  const headMoved = evidence.headSha !== identity.inspection.headSha;
  const remoteMoved = evidence.remoteSha !== identity.inspection.remoteSha;
  const workspaceMoved = fingerprint.fingerprint !== evidence.fingerprint;
  if (headMoved || remoteMoved || workspaceMoved) {
    const allowed = await allowsUnconfirmedEnvironmentResume(
      request,
      identity,
      evidence,
      actionId,
      signal,
    );
    if (!allowed) {
      return {
        ok: false,
        reason: "blocked",
        detail: headMoved || remoteMoved ? "environment_mismatch" : "workspace_changed",
        state: identity.state,
      };
    }
  }
  if (evidence.sessionId !== null) {
    const resume = verifyResumeIdentity({
      provider: evidence.provider,
      sessionProvider: identity.state.agent,
      sessionId: identity.state.sessionId,
      confirmedSessionId: evidence.sessionId,
      workspace: identity.inspection.canonicalRoot,
      sessionWorkspace: identity.state.workspace,
    });
    if (!resume.ok) {
      return { ...resume, action: "blocked", state: identity.state };
    }
  }
  return { ok: true, fingerprint: fingerprint.fingerprint };
}

async function allowsUnconfirmedEnvironmentResume(
  request,
  identity,
  evidence,
  actionId,
  signal,
) {
  if (
    identity.state.sessionId !== null ||
    evidence.sessionId !== null ||
    identity.inspection.clean !== true ||
    !(actionId.startsWith("implement-") || actionId.startsWith("fix-")) ||
    identity.state.pendingAction?.actionId !== actionId ||
    identity.state.pendingAction?.outcome?.result === "completed"
  ) {
    return false;
  }
  if (
    evidence.remoteSha !== identity.inspection.remoteSha &&
    identity.inspection.remoteSha !== identity.inspection.headSha
  ) {
    return false;
  }
  if (evidence.headSha !== identity.inspection.headSha) {
    const descended = await headDescendsFrom(
      identity.inspection.canonicalRoot,
      evidence.headSha,
      identity.inspection.headSha,
      signal,
    );
    if (!descended) {
      return false;
    }
  }
  const verified = await verifyAuditReference({
    path: identity.state.pendingAction.logRef,
    hash: identity.state.pendingAction.outcome?.hash,
    invocationId: actionId,
    directory: await auditDirectoryFor(request.state),
  });
  return (
    verified.ok === true &&
    verified.record.sessionId === null &&
    verified.record.failure?.detail === "environment_unconfirmed"
  );
}

async function auditDirectoryFor(state) {
  const file = await resolveSafeRunFile(state, "state.json");
  return join(file.directory, "audit");
}

async function headDescendsFrom(cwd, ancestor, head, signal) {
  try {
    await execFileAsync(
      "git",
      ["-C", cwd, "merge-base", "--is-ancestor", ancestor, head],
      { signal },
    );
    return true;
  } catch {
    return false;
  }
}

async function loadEnvironmentEvidence(state, actionId) {
  if (!isSafeIdentifier(actionId)) {
    return { ok: false, reason: "evidence_missing" };
  }
  try {
    const file = await resolveSafeRunFile(state, environmentFileName(actionId));
    const text = await readFile(file.path, "utf8");
    const evidence = JSON.parse(text);
    if (
      evidence === null ||
      typeof evidence !== "object" ||
      typeof evidence.planId !== "string" ||
      typeof evidence.runId !== "string" ||
      typeof evidence.actionId !== "string" ||
      evidence.actionId !== actionId ||
      typeof evidence.planHash !== "string" ||
      typeof evidence.workspace !== "string" ||
      typeof evidence.branch !== "string" ||
      typeof evidence.headSha !== "string" ||
      (evidence.remoteQuery !== "ok" && evidence.remoteQuery !== "failed") ||
      !("remoteSha" in evidence) ||
      typeof evidence.fingerprint !== "string" ||
      typeof evidence.provider !== "string"
    ) {
      return { ok: false, reason: "evidence_missing" };
    }
    return { ok: true, evidence };
  } catch {
    return { ok: false, reason: "evidence_missing" };
  }
}

function environmentFileName(actionId) {
  return `environment-${actionId}.json`;
}

function lastInvocationActionId(state) {
  if (state.pendingAction?.kind === INVOCATION_KIND) {
    return state.pendingAction.actionId;
  }
  for (let index = state.history.length - 1; index >= 0; index -= 1) {
    const event = state.history[index];
    if (event?.kind === INVOCATION_KIND && typeof event.actionId === "string") {
      return event.actionId;
    }
  }
  return null;
}

function isRetryInvocation(request, state) {
  if (request?.retry === true) {
    return true;
  }
  if (state.status === "paused" || state.status === "blocked") {
    return true;
  }
  const pending = state.pendingAction;
  return (
    pending !== null &&
    pending.kind === INVOCATION_KIND &&
    pending.status === "outcome" &&
    pending.outcome !== null &&
    pending.outcome.result !== "completed"
  );
}

async function persistInvocationPrompt(request) {
  if (typeof request.prompt !== "string" || request.prompt.trim() === "") {
    return { ok: false, reason: "invalid_prompt" };
  }
  if (typeof request.actionId !== "string") {
    return { ok: false, reason: "invalid_action" };
  }
  try {
    const promptFile = await resolveSafeRunFile(
      request.state,
      `prompt-${request.actionId}.txt`,
    );
    const schemaFile = await resolveSafeRunFile(
      request.state,
      `schema-${request.actionId}.json`,
    );
    const schemaText =
      request.schema === undefined || request.schema === null
        ? ""
        : `${JSON.stringify(request.schema, null, 2)}\n`;
    await writeExclusiveOrMatch(promptFile.path, request.prompt);
    await writeExclusiveOrMatch(schemaFile.path, schemaText);
    return {
      ok: true,
      path: promptFile.path,
      hash: hashPrompt(request.prompt),
    };
  } catch {
    return { ok: false, reason: "prompt_persist_failed" };
  }
}

async function writeExclusiveOrMatch(path, raw) {
  const contents = storedContents(path, raw);
  try {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(contents, "utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!(error && typeof error === "object" && error.code === "EEXIST")) {
      throw error;
    }
    const existing = await readFile(path, "utf8");
    if (existing !== contents) {
      throw error;
    }
  }
}

async function sameWorkspace(left, right) {
  if (typeof left !== "string" || typeof right !== "string") {
    return false;
  }
  try {
    return (await realpath(left)) === (await realpath(right));
  } catch {
    return left === right;
  }
}

function sessionCompatible(provider, sessionId) {
  if (sessionId === null || sessionId === undefined) {
    return true;
  }
  if (provider === "cursor") {
    return isCursorCompatibleSessionId(sessionId);
  }
  if (provider === "codex") {
    return isCodexSessionId(sessionId);
  }
  return false;
}

function mergeUsage(current, next) {
  const base = current ?? emptyUsage();
  if (next === null || next === undefined) {
    return base;
  }
  return {
    inputTokens: addKnown(base.inputTokens, next.inputTokens ?? next.input_tokens),
    outputTokens: addKnown(
      base.outputTokens,
      next.outputTokens ?? next.output_tokens,
    ),
    totalTokens: addKnown(base.totalTokens, next.totalTokens ?? next.total_tokens),
    cost: addKnown(base.cost, next.cost),
  };
}

function addKnown(left, right) {
  if (typeof right !== "number" || !Number.isFinite(right)) {
    return left ?? null;
  }
  if (typeof left !== "number" || !Number.isFinite(left)) {
    return right;
  }
  return left + right;
}
