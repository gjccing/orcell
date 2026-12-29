import { createHash } from "node:crypto";
import { fingerprintWorkspace, inspectGit } from "./git-workspace.mjs";
import { isCursorSessionId, isCodexSessionId } from "./request.mjs";
import {
  loadRun,
  saveIntent,
  saveOutcome,
  updateRun,
} from "./run-state.mjs";
import { readWorkspaceLock } from "./workspace-lock.mjs";
import { currentClock, decideRecovery } from "./recovery.mjs";

const PROVIDERS = new Set(["cursor", "codex"]);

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
  const inspection = await inspectGit({ cwd: request.cwd }, signal);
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

  const reservedBudget = {
    ...budget,
    remaining:
      budget.remaining === null ? null : Math.max(0, budget.remaining - 1),
    reserved: (budget.reserved ?? 0) + 1,
  };
  const promptHash = hashPrompt(request.prompt);
  const intent = await saveIntent({
    ...request.state,
    attempts: identity.state.attempts + 1,
    budget: reservedBudget,
    agent: request.provider,
    intent: {
      actionId: request.actionId,
      kind: "agent_invocation",
      logRef: request.promptRef ?? `prompt:${promptHash}`,
    },
  });
  if (!intent.ok) {
    return intent;
  }
  return {
    ok: true,
    state: intent.state,
    promptHash,
    budget: reservedBudget,
  };
}

export async function completeInvocation(request) {
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  const budget = normalizeBudget(loaded.state.budget);
  const usage = mergeUsage(budget.usage, request.usage);
  const nextBudget = {
    ...budget,
    reserved: Math.max(0, (budget.reserved ?? 0) - 1),
    usedInvocations: (budget.usedInvocations ?? 0) + 1,
    usage,
  };
  const outcome = await saveOutcome({
    ...request.state,
    outcome: {
      actionId: loaded.state.pendingAction?.actionId,
      kind: loaded.state.pendingAction?.kind,
      result: request.result,
      logRef: request.auditRef?.path ?? loaded.state.pendingAction?.logRef,
      sessionId:
        request.sessionId !== undefined
          ? request.sessionId
          : loaded.state.sessionId,
      agent: request.provider ?? loaded.state.agent,
      budget: nextBudget,
      status: request.status,
      failureReason: request.failureReason,
      resumeAt: request.resumeAt,
    },
  });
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
  const budget = normalizeBudget(identity.state.budget);
  if (budget.limit !== null && (budget.remaining ?? 0) <= 0) {
    return { ok: false, reason: "budget_exhausted", state: identity.state };
  }
  if (request.sessionId !== undefined) {
    const resume = verifyResumeIdentity({
      provider: request.provider,
      sessionProvider: identity.state.agent,
      sessionId: request.sessionId,
      confirmedSessionId: identity.state.sessionId,
      workspace: identity.inspection.canonicalRoot,
      sessionWorkspace: identity.state.workspace,
    });
    if (!resume.ok) {
      return { ...resume, state: identity.state };
    }
  }
  if (request.contentFingerprint !== undefined) {
    const fingerprint = await fingerprintWorkspace(request.cwd, signal);
    if (fingerprint.fingerprint !== request.contentFingerprint) {
      return {
        ok: false,
        reason: "workspace_changed",
        state: identity.state,
      };
    }
  }
  if (identity.state.pendingAction?.status === "intent") {
    return {
      ok: false,
      reason: "unfinished_intent",
      action: "blocked",
      state: identity.state,
    };
  }
  return { ok: true, state: identity.state, now };
}

export async function applyRecoveryDecision(request) {
  const decision = decideRecovery(request.recovery);
  if (decision.action === "pause" || decision.action === "blocked") {
    const updated = await updateRun({
      ...request.state,
      patch: {
        status: decision.action === "blocked" ? "blocked" : "paused",
        failureReason: decision.reason,
        resumeAt: decision.resumeAt,
      },
    });
    return { ...decision, state: updated.ok ? updated.state : request.state };
  }
  return decision;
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
