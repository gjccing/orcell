import { reportConversation } from "./workflow-diagnostics.mjs";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, storedContents } from "./run-files.mjs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSignal } from "orcell/runtime";
import cursorAdapter from "../steps/cursor.mjs";
import codexAdapter from "../steps/codex.mjs";
import askHuman from "../steps/ask-human.mjs";
import { verifyAuditReference } from "./audit.mjs";
import { reclassifyStoredFailure } from "./provider-failure.mjs";
import { inspectGit } from "./git-workspace.mjs";
import {
  applyRecoveryDecision,
  completeInvocation,
  emptyUsage,
  normalizeBudget,
  prepareInvocation,
  recheckRestart,
  verifyResumeIdentity,
} from "./invocation.mjs";
import { loadPlan, isSafeIdentifier } from "./plan.mjs";
import {
  interpretPlannerResult,
  plannerSchema,
  preparePlanner,
} from "./roles.mjs";
import {
  initializeRun,
  loadRun,
  resolveSafeRunFile,
  updateRun,
} from "./run-state.mjs";
import { acquireWorkspaceLock, readWorkspaceLock } from "./workspace-lock.mjs";
import { currentClock, waitForRecovery } from "./recovery.mjs";

const PROVIDERS = new Set(["cursor", "codex"]);
const DEVELOPMENT_ROOT = dirname(fileURLToPath(new URL(".", import.meta.url)));

export async function runPlannerFlow(request, signal) {
  if (signal === undefined || signal === null) {
    try {
      signal = getSignal();
    } catch {
      signal = new AbortController().signal;
    }
  }
  throwIfAborted(signal);
  const checked = readRequest(request);
  if (!checked.ok) {
    return checked;
  }

  const plan = await loadPlan(checked.planPath);
  if (!plan.ok) {
    return plan;
  }

  const inspection = await inspectGit(
    {
      cwd: checked.cwd,
      remote: checked.remote,
      remoteBranch: checked.remoteBranch,
    },
    signal,
  );
  const lock = await holdLock(checked, plan.plan.planId, inspection, signal);
  if (!lock.ok) {
    return lock;
  }

  try {
    if (inspection.remoteQuery === "failed") {
      return { ok: false, reason: "remote_unavailable" };
    }

    const stateRef = {
      stateRoot: checked.stateRoot,
      planId: plan.plan.planId,
      runId: checked.runId,
      planHash: plan.hash,
    };
    let loaded = await loadRun(stateRef);
    if (!loaded.ok && loaded.reason === "missing") {
      const initialized = await initializeRun({
        ...stateRef,
        plan: plan.plan,
        workspace: inspection.canonicalRoot,
        branch: inspection.branch,
      });
      if (!initialized.ok) {
        return initialized;
      }
      loaded = initialized;
    } else if (!loaded.ok) {
      return loaded;
    }
    if (loaded.state.planHash !== plan.hash) {
      return { ok: false, reason: "plan_changed", state: loaded.state };
    }
    const funded = await ensureAuthorizedBudget(
      stateRef,
      loaded.state,
      checked.budget,
    );
    if (!funded.ok) {
      return funded;
    }
    loaded = funded;

    return await runHeldPlannerFlow(
      {
        ...checked,
        plan,
        inspection,
        state: stateRef,
        lockOwnerToken: lock.ownerToken,
      },
      signal,
    );
  } finally {
    if (lock.acquired) {
      await lock.release();
    }
  }
}

async function runHeldPlannerFlow(request, signal) {
  throwIfAborted(signal);
  let loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.state.status === "completed") {
    return { ok: false, reason: "completed_run", state: loaded.state };
  }
  if (loaded.unfinishedIntent) {
    return {
      ok: false,
      reason: "unfinished_intent",
      state: loaded.state,
      unfinishedIntent: true,
    };
  }

  const phase = currentPhase(request.plan.plan, loaded.state.currentPhase);
  if (phase === null) {
    return { ok: false, reason: "unknown_phase", state: loaded.state };
  }

  if (needsRecovery(loaded.state, request)) {
    const recovered = await recoverBeforeContinue(request, loaded.state, signal);
    if (!recovered.ok && recovered.reason !== "budget_exhausted") {
      return recovered;
    }
    loaded = await loadRun(request.state);
    if (!loaded.ok) {
      return loaded;
    }
  }

  const restored = await restorePlannerResult(request, loaded.state, phase);

  if (!restored.ok) {
    return restored;
  }
  loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }

  if (
    restored.result !== null &&
    restored.result.status === "ready" &&
    restored.result.planHash === request.plan.hash &&
    restored.result.phase === phase.phaseId &&
    loaded.state.pendingDecision === null
  ) {
    return {
      ok: true,
      status: "ready",
      prompt: restored.result.prompt,
      reused: true,
      state: loaded.state,
    };
  }

  if (
    loaded.state.pendingAction?.status === "outcome" &&
    loaded.state.pendingAction.kind === "agent_invocation" &&
    loaded.state.pendingAction.outcome?.result !== "completed"
  ) {
    const recovered = await recoverFailedInvocation(request, loaded.state, signal);
    if (!recovered.ok) {
      return recovered;
    }
    if (recovered.retry === true) {
      return invokePlanner(request, phase, signal, null, true);
    }
  }

  const pending = await ensurePendingDecision(
    request,
    loaded.state,
    restored.result,
    phase,
  );
  if (!pending.ok) {
    return pending;
  }
  loaded = pending.state;
  if (loaded.pendingDecision !== null) {
    if (request.deferHuman === true) {
      const loadedRequest = await loadDecisionRequest(request.state, loaded.pendingDecision);
      return {
        ok: false,
        status: "pending",
        reason: "pending_decision",
        decision: loadedRequest.ok ? loadedRequest.record : null,
        state: loaded,
      };
    }
    const resumed = await resumePendingDecision(request, loaded, phase, signal);
    if (!resumed.ok || resumed.status !== "answered") {
      return resumed;
    }
    return invokePlanner(request, phase, signal, resumed.answer);
  }

  return invokePlanner(request, phase, signal, null);
}

async function invokePlanner(request, phase, signal, answer, retry = false) {
  throwIfAborted(signal);
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  if (!consistentBudget(loaded.state.budget)) {
    return { ok: false, reason: "invalid_budget", state: loaded.state };
  }
  const plannerSession = await confirmedSession(request, loaded.state);
  if (!plannerSession.ok) {
    return plannerSession;
  }
  if (
    plannerSession.sessionId !== undefined &&
    loaded.state.agent !== null &&
    plannerSession.provider !== request.provider
  ) {
    return {
      ok: false,
      reason: "provider_mismatch",
      state: loaded.state,
    };
  }
  if (request.inspection.remoteQuery === "failed") {
    return { ok: false, reason: "remote_unavailable", state: loaded.state };
  }

  const history = await loadDecisionHistory(request.state);
  if (!history.ok) {
    return history;
  }
  const callerPrompt = await buildCallerPrompt(request, phase, history, answer);
  const preparedRole = preparePlanner({
    phase: phase.phaseId,
    prompt: callerPrompt,
    cwd: request.cwd,
  });

  const actionId = nextPlannerActionId(loaded.state);
  const sessionId = await confirmedSession(request, loaded.state);
  if (!sessionId.ok) {
    return sessionId;
  }
  const bound = await updateRun({
    ...request.state,
    patch: {
      agent: request.provider,
      sessionId: sessionId.sessionId ?? null,
    },
  });
  if (!bound.ok) {
    return bound;
  }

  const prepared = await prepareInvocation(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
      lockOwnerToken: request.lockOwnerToken,
      state: request.state,
      provider: request.provider,
      prompt: preparedRole.prompt,
      schema: plannerSchema,
      actionId,
      retry,
    },
    signal,
  );
  if (!prepared.ok) {
    return prepared;
  }

  const auditDirectory = await runAuditDirectory(request.state);
  let adapterResult;
  try {
    adapterResult = await callAdapter(request, {
      prompt: preparedRole.prompt,
      schema: preparedRole.schema,
      sessionId: sessionId.sessionId,
      auditDirectory,
      actionId,
    });
  } catch (error) {
    if (signal.aborted) {
      await pauseRun(request.state, "cancelled", null);
      throw error;
    }
    throw error;
  }

  if (adapterResult.auditRef === undefined || adapterResult.auditRef === null) {
    return {
      ok: false,
      reason: adapterResult.failure?.detail ?? "audit_required",
      state: (await loadRun(request.state)).state,
      unfinishedIntent: true,
    };
  }

  const verified = await verifyAuditReference({
    path: adapterResult.auditRef.path,
    hash: adapterResult.auditRef.hash,
    invocationId: actionId,
    directory: auditDirectory,
  });
  const interpreted = verified.ok
    ? interpretPlannerResult(
        {
          ok: adapterResult.ok,
          output: verified.record.structuredOutput ?? adapterResult.output,
          text: adapterResult.text,
          sessionId: verified.record.sessionId ?? adapterResult.sessionId,
          failure: adapterResult.failure,
        },
        preparedRole,
      )
    : {
        ok: false,
        failure: { kind: "unknown_failure", detail: verified.reason },
      };
  const completed = await completeInvocation(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
      lockOwnerToken: request.lockOwnerToken,
      state: request.state,
      actionId,
      kind: "agent_invocation",
      provider: request.provider,
      sessionId: adapterResult.sessionId ?? sessionId.sessionId,
      result: interpreted.ok ? "completed" : "failed",
      status: interpreted.ok ? "running" : "blocked",
      failureReason: interpreted.ok
        ? null
        : interpreted.failure?.detail ??
          adapterResult.failure?.kind ??
          "invalid_structured_output",
      resumeAt: null,
      auditRef: adapterResult.auditRef,
      auditDirectory,
      usage: verified.ok ? verified.record.usage : emptyUsage(),
    },
    signal,
  );
  if (!completed.ok) {
    return completed;
  }
  if (verified.ok) reportConversation("planner", request.provider, false, verified.record.sessionId);

  if (!adapterResult.ok) {
    const recovered = await recoverFailedInvocation(
      request,
      completed.state,
      signal,
      adapterResult.failure,
    );
    if (recovered.ok && recovered.retry === true) {
      return invokePlanner(request, phase, signal, answer, true);
    }
    return recovered.ok === false
      ? recovered
      : {
          ok: false,
          reason: adapterResult.failure?.kind ?? "unknown_failure",
          failure: adapterResult.failure,
          state: recovered.state ?? completed.state,
        };
  }
  if (!interpreted.ok) {
    return {
      ok: false,
      reason: interpreted.failure?.detail ?? "invalid_structured_output",
      state: completed.state,
    };
  }

  const persisted = await persistInterpretedResult(
    request,
    phase,
    interpreted.output,
    completed.state.pendingAction.actionId,
    {
      path: completed.state.pendingAction.logRef,
      hash: completed.state.pendingAction.outcome.hash,
    },
  );
  if (!persisted.ok) {
    return persisted;
  }
  if (interpreted.output.status === "ready") {
    return {
      ok: true,
      status: "ready",
      prompt: interpreted.output.prompt,
      reused: false,
      state: persisted.state,
    };
  }
  return openDecision(
    request,
    phase,
    interpreted.output.decision,
    actionId,
    signal,
  );
}

async function persistInterpretedResult(
  request,
  phase,
  output,
  actionId,
  auditRef,
) {
  if (output.status === "ready") {
    const saved = await savePlannerResult(request.state, {
      planHash: request.plan.hash,
      phase: phase.phaseId,
      status: "ready",
      prompt: output.prompt,
      actionId,
      auditPath: auditRef.path,
      auditHash: auditRef.hash,
    });
    if (!saved.ok) {
      return saved;
    }
    const updated = await updateRun({
      ...request.state,
      patch: {
        currentStage: "planned",
        status: "running",
        pendingDecision: null,
        failureReason: null,
      },
    });
    return updated.ok ? { ok: true, state: updated.state } : updated;
  }

  const decisionId = await decisionIdForAction(request.state, actionId);
  if (!decisionId.ok) {
    return decisionId;
  }
  const requestFile = await resolveSafeRunFile(
    request.state,
    `${decisionId.decisionId}-request.json`,
  );
  const record = {
    decisionId: decisionId.decisionId,
    phase: phase.phaseId,
    planHash: request.plan.hash,
    question: output.decision.question,
    options: output.decision.options,
    recommendation: output.decision.recommendation,
    evidence: output.decision.evidence,
    independentWork: output.decision.independentWork,
    actionId,
  };
  try {
    await writeExclusiveOrMatch(
      requestFile.path,
      `${JSON.stringify(record, null, 2)}\n`,
    );
  } catch {
    return { ok: false, reason: "persist_failed" };
  }
  const saved = await savePlannerResult(request.state, {
    planHash: request.plan.hash,
    phase: phase.phaseId,
    status: "decision_request",
    prompt: null,
    decisionId: decisionId.decisionId,
    actionId,
    auditPath: auditRef.path,
    auditHash: auditRef.hash,
  });
  if (!saved.ok) {
    return saved;
  }
  const updated = await updateRun({
    ...request.state,
    patch: {
      currentStage: "decision",
      status: "paused",
      pendingDecision: {
        decisionId: decisionId.decisionId,
        logRef: requestFile.path,
      },
    },
  });
  return updated.ok ? { ok: true, state: updated.state } : updated;
}

async function restorePlannerResult(request, state, phase) {
  const saved = await loadPlannerResult(request.state);
  if (!saved.ok && saved.reason !== "missing") {
    return saved;
  }
  const pending = state.pendingAction;
  if (
    pending === null ||
    pending.kind !== "agent_invocation" ||
    pending.status !== "outcome" ||
    pending.outcome?.result !== "completed"
  ) {
    return { ok: true, result: saved.ok ? saved.result : null };
  }
  if (
    saved.ok &&
    saved.result.actionId === pending.actionId &&
    saved.result.planHash === request.plan.hash &&
    saved.result.phase === phase.phaseId
  ) {
    if (
      state.pendingDecision !== null &&
      saved.result.status === "decision_request" &&
      saved.result.decisionId !== state.pendingDecision.decisionId
    ) {
      return { ok: false, reason: "decision_mismatch", state };
    }
    const bound = await bindSavedResult(request, saved.result, pending, phase);
    if (!bound.ok) {
      return bound;
    }
    return { ok: true, result: saved.result };
  }
  const recovered = await recoverResultFromAudit(request, pending, phase);
  if (!recovered.ok) {
    return recovered;
  }
  if (recovered.result === null) {
    return {
      ok: true,
      result:
        saved.ok && saved.result.phase === phase.phaseId ? saved.result : null,
    };
  }
  return { ok: true, result: recovered.result };
}

async function recoverResultFromAudit(request, pending, phase) {
  const checkpoint = outcomeCheckpoint(pending);
  if (!checkpoint.ok) {
    return checkpoint;
  }
  const auditDirectory = await runAuditDirectory(request.state);
  const verified = await verifyAuditReference({
    path: checkpoint.path,
    hash: checkpoint.hash,
    invocationId: checkpoint.actionId,
    directory: auditDirectory,
  });
  if (!verified.ok) {
    return { ok: false, reason: "blocked", detail: verified.reason };
  }
  if (verified.record.structuredOutput?.role !== "planner") {
    return { ok: true, result: null };
  }
  const interpreted = interpretPlannerResult(
    {
      ok: true,
      output: verified.record.structuredOutput,
      sessionId: verified.record.sessionId,
    },
    { phase: phase.phaseId },
  );
  if (!interpreted.ok) {
    return {
      ok: false,
      reason: interpreted.failure?.detail ?? "invalid_structured_output",
    };
  }
  const persisted = await persistInterpretedResult(
    request,
    phase,
    interpreted.output,
    checkpoint.actionId,
    { path: checkpoint.path, hash: checkpoint.hash },
  );
  if (!persisted.ok) {
    return persisted;
  }
  const saved = await loadPlannerResult(request.state);
  return saved.ok ? { ok: true, result: saved.result } : saved;
}

async function bindSavedResult(request, result, pending, phase) {
  const checkpoint = outcomeCheckpoint(pending);
  if (!checkpoint.ok) {
    return checkpoint;
  }
  if (
    typeof result.auditPath !== "string" ||
    typeof result.auditHash !== "string" ||
    result.actionId !== checkpoint.actionId ||
    result.auditPath !== checkpoint.path ||
    result.auditHash !== checkpoint.hash
  ) {
    return { ok: false, reason: "blocked", detail: "result_unbound" };
  }
  const verified = await verifyAuditReference({
    path: checkpoint.path,
    hash: checkpoint.hash,
    invocationId: checkpoint.actionId,
    directory: await runAuditDirectory(request.state),
  });
  if (!verified.ok) {
    return { ok: false, reason: "blocked", detail: verified.reason };
  }
  const interpreted = interpretPlannerResult(
    {
      ok: true,
      output: verified.record.structuredOutput,
      sessionId: verified.record.sessionId,
    },
    { phase: phase.phaseId },
  );
  if (!interpreted.ok || interpreted.output.status !== result.status) {
    return { ok: false, reason: "blocked", detail: "result_mismatch" };
  }
  if (result.status === "ready") {
    if (result.prompt !== interpreted.output.prompt) {
      return { ok: false, reason: "blocked", detail: "result_mismatch" };
    }
    return { ok: true };
  }
  if (typeof result.decisionId !== "string") {
    return { ok: false, reason: "blocked", detail: "result_mismatch" };
  }
  const loadedRequest = await loadDecisionRequest(request.state, {
    decisionId: result.decisionId,
  });
  if (!loadedRequest.ok) {
    return loadedRequest;
  }
  if (!sameDecisionContent(loadedRequest.record, interpreted.output.decision)) {
    return { ok: false, reason: "blocked", detail: "result_mismatch" };
  }
  return { ok: true };
}

async function recoverFailedInvocation(request, state, signal, failure) {
  const budget = normalizeBudget(state.budget);
  const auditFailure = failure ?? (await failureFromAudit(request, state));
  const applied = await applyRecoveryDecision({
    cwd: request.cwd,
    remote: request.remote,
    remoteBranch: request.remoteBranch,
    lockOwnerToken: request.lockOwnerToken,
    state: request.state,
    signal,
    recovery: {
      failure: auditFailure,
      attempt: Math.max(0, state.attempts - 1),
      maxAttempts: budget.maxAttempts ?? 0,
      safeToRetry: true,
      previousInvocationComplete: true,
      budgetExhausted:
        budget.limit !== null && (budget.remaining ?? 0) <= 0,
      unfinishedIntent: false,
    },
  });
  if (
    applied.action === "wait" ||
    (applied.action === "retry" && (applied.waitMs ?? 0) > 0)
  ) {
    const waited = await waitForRecovery(
      {
        waitMs: applied.waitMs,
        clock: request.clock ?? currentClock(),
      },
      signal,
    );
    if (!waited.ok) {
      return waited;
    }
    return { ok: true, retry: true, state: applied.state ?? state };
  }
  if (applied.action === "retry") {
    return { ok: true, retry: true, state: applied.state ?? state };
  }
  return {
    ok: false,
    reason: applied.reason ?? auditFailure.kind ?? "blocked",
    action: applied.action,
    failure: auditFailure,
    resumeAt: applied.resumeAt ?? auditFailure.retryAt ?? null,
    state: applied.state ?? state,
  };
}

async function failureFromAudit(request, state) {
  const pending = state.pendingAction;
  const checkpoint = outcomeCheckpoint(pending);
  if (!checkpoint.ok) {
    return { kind: "unknown_failure", retryAt: null };
  }
  const verified = await verifyAuditReference({
    path: checkpoint.path,
    hash: checkpoint.hash,
    invocationId: checkpoint.actionId,
    directory: await runAuditDirectory(request.state),
  });
  if (verified.ok && verified.record.failure !== null) {
    return reclassifyStoredFailure(
      verified.record.failure,
      verified.record.response,
      verified.record.endedAt,
    );
  }
  if (verified.ok) {
    return reclassifyStoredFailure(null, verified.record.response, verified.record.endedAt);
  }
  return { kind: "unknown_failure", retryAt: null };
}

async function openDecision(request, phase, decision, actionId, signal) {
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.state.pendingDecision === null) {
    return { ok: false, reason: "missing_decision", state: loaded.state };
  }
  const current = await loadRun(request.state);
  if (!current.ok) {
    return current;
  }
  return deferOrResumeDecision(request, phase, signal);
}

async function deferOrResumeDecision(request, phase, signal) {
  const current = await loadRun(request.state);
  if (!current.ok) {
    return current;
  }
  if (request.deferHuman === true && current.state.pendingDecision !== null) {
    const loadedRequest = await loadDecisionRequest(request.state, current.state.pendingDecision);
    return {
      ok: false,
      status: "pending",
      reason: "pending_decision",
      decision: loadedRequest.ok ? loadedRequest.record : null,
      state: current.state,
    };
  }
  const resumed = await resumePendingDecision(request, current.state, phase, signal);
  if (!resumed.ok || resumed.status !== "answered") {
    return resumed;
  }
  return invokePlanner(request, phase, signal, resumed.answer);
}

async function resumePendingDecision(request, state, phase, signal) {
  throwIfAborted(signal);
  const pending = state.pendingDecision;
  const loadedRequest = await loadDecisionRequest(request.state, pending);
  if (!loadedRequest.ok) {
    return loadedRequest;
  }
  if (
    loadedRequest.record.planHash !== request.plan.hash ||
    loadedRequest.record.phase !== phase.phaseId
  ) {
    return {
      ok: false,
      reason: "decision_mismatch",
      state,
    };
  }

  const answerPath = (
    await resolveSafeRunFile(request.state, `${pending.decisionId}.json`)
  ).path;
  let human;
  try {
    human = await askHuman({
      decisionId: pending.decisionId,
      phase: phase.phaseId,
      question: loadedRequest.record.question,
      options: loadedRequest.record.options,
      recommendation: loadedRequest.record.recommendation,
      evidence: loadedRequest.record.evidence,
      independentWork: loadedRequest.record.independentWork,
      statePath: answerPath,
    });
  } catch (error) {
    if (signal.aborted) {
      await pauseRun(request.state, "cancelled", null);
      throw error;
    }
    throw error;
  }

  if (human.status !== "answered") {
    await pauseRun(request.state, human.reason ?? human.status, null);
    const paused = await loadRun(request.state);
    return {
      ok: false,
      status: human.status,
      reason: human.reason ?? "pending_decision",
      decision: loadedRequest.record,
      state: paused.ok ? paused.state : state,
    };
  }

  return persistAnsweredDecision(
    request,
    phase,
    pending,
    loadedRequest.record,
    human,
  );
}

async function persistAnsweredDecision(
  request,
  phase,
  pending,
  decision,
  human,
) {
  const history = await loadDecisionHistory(request.state);
  if (!history.ok) {
    return history;
  }
  if (!history.entries.some((entry) => entry.decisionId === pending.decisionId)) {
    history.entries.push({
      decisionId: pending.decisionId,
      phase: phase.phaseId,
      planHash: request.plan.hash,
      question: decision.question,
      options: decision.options,
      recommendation: decision.recommendation,
      evidence: decision.evidence,
      independentWork: decision.independentWork,
      answer: human.answer,
      answeredAt: human.answeredAt,
    });
    const historyFile = await resolveSafeRunFile(request.state, "decisions.json");
    try {
      await writeAtomic(historyFile.path, `${JSON.stringify({ entries: history.entries }, null, 2)}\n`);
    } catch {
      return { ok: false, reason: "persist_failed" };
    }
  }

  const cleared = await updateRun({
    ...request.state,
    patch: {
      pendingDecision: null,
      currentStage: "plan",
      status: "running",
      failureReason: null,
    },
  });
  if (!cleared.ok) {
    return cleared;
  }
  return {
    ok: true,
    status: "answered",
    answer: human.answer,
    state: cleared.state,
  };
}

async function recoverBeforeContinue(request, state, signal) {
  const clock = request.clock ?? currentClock();
  if (state.resumeAt !== null && Date.parse(state.resumeAt) > clock.now()) {
    return {
      ok: false,
      reason: "resume_wait",
      resumeAt: state.resumeAt,
      state,
    };
  }
  if (state.attempts === 0 && state.pendingDecision === null) {
    return { ok: true, state };
  }
  if (
    request.retry !== true &&
    request.restart !== true &&
    state.status === "running" &&
    state.resumeAt === null &&
    state.pendingDecision === null &&
    state.pendingAction?.status === "outcome" &&
    state.pendingAction.outcome?.result === "completed"
  ) {
    return { ok: true, state };
  }
  const checked = await recheckRestart(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
      lockOwnerToken: request.lockOwnerToken,
      state: request.state,
      clock,
    },
    signal,
  );
  if (!checked.ok) {
    return checked;
  }
  return adoptUnconfirmedEnvironmentResume(request, checked.state, signal);
}

async function adoptUnconfirmedEnvironmentResume(request, state, signal) {
  const pending = state.pendingAction;
  if (
    state.sessionId !== null ||
    pending?.kind !== "agent_invocation" ||
    pending.status !== "outcome" ||
    pending.outcome?.result === "completed" ||
    typeof pending.actionId !== "string" ||
    !(pending.actionId.startsWith("implement-") || pending.actionId.startsWith("fix-"))
  ) {
    return { ok: true, state };
  }
  const verified = await verifyAuditReference({
    path: pending.logRef,
    hash: pending.outcome?.hash,
    invocationId: pending.actionId,
    directory: await runAuditDirectory(request.state),
  });
  if (
    !verified.ok ||
    verified.record.sessionId !== null ||
    verified.record.failure?.detail !== "environment_unconfirmed"
  ) {
    return { ok: true, state };
  }
  const saved = await loadPlannerResult(request.state);
  const phase = currentPhase(request.plan.plan, state.currentPhase);
  if (
    !saved.ok ||
    saved.result.status !== "ready" ||
    saved.result.planHash !== request.plan.hash ||
    phase === null ||
    saved.result.phase !== phase.phaseId ||
    state.pendingDecision !== null
  ) {
    return {
      ok: false,
      reason: "blocked",
      detail: "planner_result_invalid",
      state,
    };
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
    inspection.clean === true &&
    inspection.remoteSha === inspection.headSha &&
    state.baseSha !== inspection.headSha
  ) {
    return updateRun({
      ...request.state,
      patch: { baseSha: inspection.headSha },
    });
  }
  return { ok: true, state };
}

async function confirmedSession(request, state) {
  const auditDirectory = await runAuditDirectory(request.state);
  for (let index = state.history.length - 1; index >= 0; index -= 1) {
    const event = state.history[index];
    if (
      event.event !== "outcome" ||
      event.kind !== "agent_invocation" ||
      event.outcome?.result !== "completed" ||
      typeof event.logRef !== "string" ||
      typeof event.outcome?.hash !== "string"
    ) {
      continue;
    }
    const verified = await verifyAuditReference({
      path: event.logRef,
      hash: event.outcome.hash,
      invocationId: event.actionId,
      directory: auditDirectory,
    });
    if (!verified.ok || verified.record.structuredOutput?.role !== "planner") {
      continue;
    }
    if (verified.record.provider !== request.provider) {
      return { ok: false, reason: "provider_mismatch", state };
    }
    if (verified.record.sessionId === null) {
      return { ok: true, sessionId: undefined, provider: verified.record.provider };
    }
    const resume = verifyResumeIdentity({
      provider: request.provider,
      sessionProvider: verified.record.provider,
      sessionId: verified.record.sessionId,
      confirmedSessionId: verified.record.sessionId,
      workspace: state.workspace,
      sessionWorkspace: state.workspace,
    });
    if (!resume.ok) {
      return { ...resume, state };
    }
    return {
      ok: true,
      sessionId: verified.record.sessionId,
      provider: verified.record.provider,
    };
  }
  return { ok: true, sessionId: undefined };
}

async function callAdapter(request, invocation) {
  const input = {
    prompt: invocation.prompt,
    cwd: request.cwd,
    schema: invocation.schema,
    audit: {
      enabled: true,
      directory: invocation.auditDirectory,
      invocationId: invocation.actionId,
    },
  };
  if (request.model !== undefined) {
    input.model = request.model;
  }
  if (invocation.sessionId !== undefined) {
    input.sessionId = invocation.sessionId;
  }
  if (request.provider === "cursor") {
    return cursorAdapter(input);
  }
  return codexAdapter(input);
}

async function buildCallerPrompt(request, phase, history, answer) {
  const spec = await readOptional(request.specPath);
  const plannerRole = await readOptional(join(DEVELOPMENT_ROOT, "roles/planner.md"));
  const implementTemplate = await readOptional(
    join(DEVELOPMENT_ROOT, "templates/implement.md"),
  );
  const decisionTemplate = await readOptional(
    join(DEVELOPMENT_ROOT, "templates/decision.md"),
  );
  const agents = await readOptional(join(request.cwd, "AGENTS.md"));
  const decisions = history.entries
    .map((entry) => `- ${entry.decisionId}: ${entry.question} => ${entry.answer}`)
    .join("\n");

  return [
    "Produce a self-contained implementation prompt for a fresh session.",
    "Do not depend on any prior chat.",
    "Do not enlarge the assigned phase scope.",
    "Do not grant Git, budget, provider or other authorization.",
    "The plan text is not Git authority.",
    `Repository workspace: ${request.inspection.canonicalRoot}`,
    `Branch: ${request.inspection.branch}`,
    `Verified base: ${request.inspection.headSha}`,
    `Plan ID: ${request.plan.plan.planId}`,
    `Plan hash: ${request.plan.hash}`,
    `Phase: ${phase.phaseId}`,
    `Goal: ${phase.goal}`,
    `Scope: ${phase.scope}`,
    `Constraints: ${phase.constraints}`,
    "Acceptance:",
    ...phase.acceptance.map((item) => `- ${item}`),
    "----- BEGIN PLAN -----",
    request.plan.markdown,
    "----- END PLAN -----",
    "----- BEGIN DECISION HISTORY -----",
    decisions === "" ? "(none)" : decisions,
    answer === null ? "" : `Latest owner answer: ${answer}`,
    "----- END DECISION HISTORY -----",
    spec === null ? "" : "----- BEGIN PHASE SPEC -----",
    spec ?? "",
    spec === null ? "" : "----- END PHASE SPEC -----",
    "----- BEGIN PLANNER ROLE -----",
    plannerRole ?? "",
    "----- END PLANNER ROLE -----",
    "----- BEGIN IMPLEMENT TEMPLATE -----",
    implementTemplate ?? "",
    "----- END IMPLEMENT TEMPLATE -----",
    "----- BEGIN DECISION TEMPLATE -----",
    decisionTemplate ?? "",
    "----- END DECISION TEMPLATE -----",
    agents === null ? "" : "----- BEGIN AGENTS -----",
    agents ?? "",
    agents === null ? "" : "----- END AGENTS -----",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function needsRecovery(state, request) {
  return (
    request.restart === true ||
    request.retry === true ||
    state.status === "paused" ||
    state.status === "blocked" ||
    state.resumeAt !== null ||
    state.attempts > 0 ||
    state.pendingDecision !== null
  );
}

function nextPlannerActionId(state) {
  const used = state.history.filter(
    (event) => event.event === "intent" && event.kind === "agent_invocation",
  ).length;
  return `planner-${used + 1}`;
}

function currentPhase(plan, phaseId) {
  return plan.phases.find((phase) => phase.phaseId === phaseId) ?? null;
}

async function ensureAuthorizedBudget(stateRef, state, requested) {
  if (state.budget === null) {
    if (state.attempts !== 0 || state.status !== "initialized") {
      return { ok: false, reason: "budget_required", state };
    }
    const budget = authorizedBudget(requested);
    if (budget === null) {
      return { ok: false, reason: "budget_required", state };
    }
    return updateRun({
      ...stateRef,
      patch: { budget },
    });
  }
  if (!consistentBudget(state.budget)) {
    return { ok: false, reason: "invalid_budget", state };
  }
  return { ok: true, state };
}

async function ensurePendingDecision(request, state, result, phase) {
  if (state.pendingDecision !== null) {
    const matched = await matchPendingDecision(request, state, result, phase);
    return matched.ok ? { ok: true, state } : matched;
  }
  if (result === null || result.status !== "decision_request") {
    return { ok: true, state };
  }
  const matched = await matchPendingDecision(
    request,
    { ...state, pendingDecision: { decisionId: result.decisionId } },
    result,
    phase,
  );
  if (!matched.ok) {
    return matched;
  }
  const requestFile = await resolveSafeRunFile(
    request.state,
    `${result.decisionId}-request.json`,
  );
  const updated = await updateRun({
    ...request.state,
    patch: {
      currentStage: "decision",
      status: "paused",
      pendingDecision: {
        decisionId: result.decisionId,
        logRef: requestFile.path,
      },
    },
  });
  return updated.ok ? { ok: true, state: updated.state } : updated;
}

async function matchPendingDecision(request, state, result, phase) {
  const pending = state.pendingDecision;
  if (
    result === null ||
    result.status !== "decision_request" ||
    result.decisionId !== pending.decisionId ||
    result.phase !== phase.phaseId ||
    result.planHash !== request.plan.hash ||
    result.actionId !== state.pendingAction?.actionId
  ) {
    return { ok: false, reason: "decision_mismatch", state };
  }
  const loadedRequest = await loadDecisionRequest(request.state, pending);
  if (!loadedRequest.ok) {
    return loadedRequest;
  }
  if (
    loadedRequest.record.planHash !== request.plan.hash ||
    loadedRequest.record.phase !== phase.phaseId ||
    loadedRequest.record.actionId !== result.actionId ||
    loadedRequest.record.decisionId !== result.decisionId
  ) {
    return { ok: false, reason: "decision_mismatch", state };
  }
  return { ok: true };
}

function outcomeCheckpoint(pending) {
  if (
    pending === null ||
    typeof pending.actionId !== "string" ||
    typeof pending.logRef !== "string" ||
    typeof pending.outcome?.hash !== "string"
  ) {
    return { ok: false, reason: "blocked", detail: "audit_required" };
  }
  return {
    ok: true,
    actionId: pending.actionId,
    path: pending.logRef,
    hash: pending.outcome.hash,
  };
}

async function decisionIdForAction(state, actionId) {
  const history = await loadDecisionHistory(state);
  if (!history.ok) {
    return history;
  }
  const limit = history.entries.length + 2;
  for (let index = 1; index <= limit; index += 1) {
    const decisionId = `decision-${index}`;
    const file = await resolveSafeRunFile(state, `${decisionId}-request.json`);
    const loaded = await readJsonRecord(file.path);
    if (loaded.ok && loaded.value?.actionId === actionId) {
      return { ok: true, decisionId };
    }
    if (!loaded.ok && loaded.reason !== "missing") {
      return loaded;
    }
  }
  return { ok: true, decisionId: `decision-${history.entries.length + 1}` };
}

function sameDecisionContent(record, decision) {
  return (
    decision !== null &&
    typeof decision === "object" &&
    record.question === decision.question &&
    sameStringList(record.options, decision.options) &&
    record.recommendation === decision.recommendation &&
    record.evidence === decision.evidence &&
    record.independentWork === decision.independentWork
  );
}

function sameStringList(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function authorizedBudget(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  if (!isPositiveInteger(value.limit)) {
    return null;
  }
  const remaining =
    value.remaining === undefined ? value.limit : value.remaining;
  const maxAttempts =
    value.maxAttempts === undefined ? value.limit : value.maxAttempts;
  if (
    !isNonNegativeInteger(remaining) ||
    remaining !== value.limit ||
    !isPositiveInteger(maxAttempts)
  ) {
    return null;
  }
  return {
    remaining,
    limit: value.limit,
    maxAttempts,
    usedInvocations: 0,
    reserved: 0,
    usage: emptyUsage(),
  };
}

function consistentBudget(budget) {
  if (budget === null || typeof budget !== "object" || Array.isArray(budget)) {
    return false;
  }
  return (
    isPositiveInteger(budget.limit) &&
    isNonNegativeInteger(budget.remaining) &&
    budget.remaining <= budget.limit &&
    isPositiveInteger(budget.maxAttempts) &&
    isNonNegativeInteger(budget.usedInvocations) &&
    isNonNegativeInteger(budget.reserved) &&
    budget.remaining + budget.usedInvocations + budget.reserved === budget.limit
  );
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

async function holdLock(request, planId, inspection, signal) {
  if (typeof request.lockOwnerToken === "string") {
    const existing = await readWorkspaceLock({ cwd: request.cwd }, signal);
    if (
      existing.ok &&
      existing.lock.ownerToken === request.lockOwnerToken &&
      existing.lock.planId === planId &&
      existing.lock.runId === request.runId &&
      existing.lock.workspace === inspection.canonicalRoot
    ) {
      return {
        ok: true,
        acquired: false,
        ownerToken: request.lockOwnerToken,
        release: async () => ({ ok: true }),
      };
    }
    return { ok: false, reason: "lock_required" };
  }
  const acquired = await acquireWorkspaceLock(
    {
      cwd: request.cwd,
      planId,
      runId: request.runId,
    },
    signal,
  );
  if (!acquired.ok) {
    return acquired;
  }
  return {
    ok: true,
    acquired: true,
    ownerToken: acquired.lock.ownerToken,
    release: () => acquired.release(),
  };
}

async function runAuditDirectory(state) {
  const file = await resolveSafeRunFile(state, "state.json");
  const directory = join(file.directory, "audit");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

async function loadPlannerResult(state) {
  const file = await resolveSafeRunFile(state, "planner-result.json");
  const loaded = await readJsonRecord(file.path);
  if (!loaded.ok) {
    return loaded;
  }
  const result = loaded.value;
  if (
    result === null ||
    typeof result !== "object" ||
    typeof result.planHash !== "string" ||
    typeof result.phase !== "string" ||
    typeof result.actionId !== "string" ||
    typeof result.auditPath !== "string" ||
    typeof result.auditHash !== "string" ||
    (result.status !== "ready" && result.status !== "decision_request")
  ) {
    return { ok: false, reason: "invalid_planner_result" };
  }
  if (result.status === "ready" && typeof result.prompt !== "string") {
    return { ok: false, reason: "invalid_planner_result" };
  }
  if (
    result.status === "decision_request" &&
    (typeof result.decisionId !== "string" || !isSafeIdentifier(result.decisionId))
  ) {
    return { ok: false, reason: "invalid_planner_result" };
  }
  return { ok: true, result };
}

async function savePlannerResult(state, result) {
  try {
    const file = await resolveSafeRunFile(state, "planner-result.json");
    const existing = await loadPlannerResult(state);
    if (!existing.ok && existing.reason !== "missing") {
      return existing;
    }
    await writeAtomic(file.path, `${JSON.stringify(result, null, 2)}\n`);
    return { ok: true };
  } catch {
    return { ok: false, reason: "persist_failed" };
  }
}

async function loadDecisionHistory(state) {
  const file = await resolveSafeRunFile(state, "decisions.json");
  const loaded = await readJsonRecord(file.path);
  if (!loaded.ok && loaded.reason === "missing") {
    return { ok: true, entries: [] };
  }
  if (!loaded.ok) {
    return loaded;
  }
  if (!Array.isArray(loaded.value?.entries)) {
    return { ok: false, reason: "invalid_decision_history" };
  }
  return { ok: true, entries: loaded.value.entries };
}

async function loadDecisionRequest(state, pending) {
  const file = await resolveSafeRunFile(
    state,
    `${pending.decisionId}-request.json`,
  );
  const loaded = await readJsonRecord(file.path);
  if (!loaded.ok) {
    return loaded.reason === "missing"
      ? { ok: false, reason: "missing_decision" }
      : loaded;
  }
  const record = loaded.value;
  if (
    record === null ||
    typeof record !== "object" ||
    record.decisionId !== pending.decisionId ||
    typeof record.question !== "string" ||
    !Array.isArray(record.options)
  ) {
    return { ok: false, reason: "invalid_decision" };
  }
  return { ok: true, record };
}

async function pauseRun(state, reason, resumeAt) {
  await updateRun({
    ...state,
    patch: {
      status: "paused",
      failureReason: reason,
      resumeAt,
    },
  });
}

function readRequest(request) {
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    return { ok: false, reason: "invalid_request" };
  }
  if (typeof request.cwd !== "string" || !isAbsolute(request.cwd)) {
    return { ok: false, reason: "invalid_cwd" };
  }
  if (typeof request.planPath !== "string" || !isAbsolute(request.planPath)) {
    return { ok: false, reason: "invalid_plan_path" };
  }
  if (typeof request.stateRoot !== "string" || !isAbsolute(request.stateRoot)) {
    return { ok: false, reason: "invalid_state_root" };
  }
  if (!isSafeIdentifier(request.runId)) {
    return { ok: false, reason: "invalid_run_id" };
  }
  if (!PROVIDERS.has(request.provider)) {
    return { ok: false, reason: "invalid_provider" };
  }
  if (
    request.model !== undefined &&
    (typeof request.model !== "string" || request.model.trim() === "")
  ) {
    return { ok: false, reason: "invalid_model" };
  }
  if (
    request.specPath !== undefined &&
    (typeof request.specPath !== "string" || !isAbsolute(request.specPath))
  ) {
    return { ok: false, reason: "invalid_spec_path" };
  }
  return {
    ok: true,
    cwd: request.cwd,
    planPath: request.planPath,
    stateRoot: request.stateRoot,
    runId: request.runId,
    provider: request.provider,
    model: request.model,
    specPath: request.specPath,
    lockOwnerToken: request.lockOwnerToken,
    remote: request.remote,
    remoteBranch: request.remoteBranch,
    budget: request.budget,
    restart: request.restart === true,
    retry: request.retry === true,
    clock: request.clock,
    deferHuman: request.deferHuman === true,
  };
}

async function readOptional(path) {
  if (typeof path !== "string") {
    return null;
  }
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function readJsonRecord(path) {
  try {
    const text = await readFile(path, "utf8");
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false, reason: "invalid_record" };
    }
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: "unreadable_record" };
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

async function writeAtomic(path, contents) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${randomBytes(16).toString("hex")}.tmp`;
  let handle = null;
  let created = false;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    created = true;
    await handle.writeFile(contents, "utf8");
    await handle.close();
    handle = null;
    await rename(temporaryPath, path);
  } catch (error) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // The handle may already be closed.
      }
    }
    if (created) {
      try {
        await unlink(temporaryPath);
      } catch {
        // The temporary file may already have been moved or removed.
      }
    }
    throw error;
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason;
  }
}
