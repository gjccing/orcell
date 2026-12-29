import { createHash } from "node:crypto";
import { open, readFile, realpath, writeFile } from "node:fs/promises";
import { verifyAuditReference } from "./audit.mjs";
import { fingerprintRecoveryWorkspace, inspectGit } from "./git-workspace.mjs";
import { isCursorSessionId, isCodexSessionId } from "./request.mjs";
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
  if (request.provider === "cursor" && !isCursorSessionId(request.sessionId)) {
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

  const existingEvidence = await loadEnvironmentEvidence(request.state);
  if (existingEvidence.ok) {
    const preserved = await assertRecoveryEvidence(
      request,
      identity,
      existingEvidence.evidence,
      signal,
    );
    if (!preserved.ok) {
      return preserved;
    }
  } else if (identity.state.pendingAction !== null) {
    return {
      ok: false,
      reason: "blocked",
      detail: "evidence_missing",
      state: identity.state,
    };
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
      (request.provider === "cursor" && !isCursorSessionId(request.sessionId)) ||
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
  const evidence = await loadEnvironmentEvidence(request.state);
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
  try {
    const file = await resolveSafeRunFile(request.state, "environment.json");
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
    const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
    const existing = await loadEnvironmentEvidence(request.state);
    if (existing.ok && existing.evidence.actionId !== request.actionId) {
      await writeFileExclusiveReplace(file.path, serialized);
    } else {
      await writeExclusiveOrMatch(file.path, serialized);
    }
    return { ok: true, evidence };
  } catch {
    return { ok: false, reason: "evidence_persist_failed" };
  }
}

async function assertRecoveryEvidence(request, identity, evidence, signal) {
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
  const boundActionId =
    identity.state.pendingAction?.actionId ?? evidence.actionId;
  if (
    evidence.planId !== identity.state.planId ||
    evidence.runId !== identity.state.runId ||
    evidence.actionId !== boundActionId ||
    evidence.planHash !== identity.state.planHash ||
    evidence.workspace !== identity.inspection.canonicalRoot ||
    evidence.branch !== identity.inspection.branch ||
    evidence.headSha !== identity.inspection.headSha ||
    evidence.remoteQuery !== identity.inspection.remoteQuery ||
    evidence.remoteSha !== identity.inspection.remoteSha
  ) {
    return {
      ok: false,
      reason: "blocked",
      detail: "environment_mismatch",
      state: identity.state,
    };
  }
  const file = await resolveSafeRunFile(request.state, "environment.json");
  const fingerprint = await fingerprintRecoveryWorkspace(
    {
      cwd: request.cwd,
      stateDirectory: file.directory,
    },
    signal,
  );
  if (fingerprint.fingerprint !== evidence.fingerprint) {
    return {
      ok: false,
      reason: "blocked",
      detail: "workspace_changed",
      state: identity.state,
    };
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

async function loadEnvironmentEvidence(state) {
  try {
    const file = await resolveSafeRunFile(state, "environment.json");
    const text = await readFile(file.path, "utf8");
    const evidence = JSON.parse(text);
    if (
      evidence === null ||
      typeof evidence !== "object" ||
      typeof evidence.planId !== "string" ||
      typeof evidence.runId !== "string" ||
      typeof evidence.actionId !== "string" ||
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

async function writeFileExclusiveReplace(path, contents) {
  await writeFile(path, contents, { encoding: "utf8", mode: 0o600 });
}

async function writeExclusiveOrMatch(path, contents) {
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
    return isCursorSessionId(sessionId);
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
