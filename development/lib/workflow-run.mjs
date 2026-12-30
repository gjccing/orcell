import { diagnose } from "./workflow-diagnostics.mjs";
import { randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { readFile, writeFile } from "./run-files.mjs";
import { isAbsolute, join, resolve } from "node:path";
import { getSignal } from "orcell/runtime";
import askHuman from "../steps/ask-human.mjs";
import discordStep from "../steps/discord.mjs";
import { verifyAuditReference } from "./audit.mjs";
import { synchronizeCandidate, workingTreeMatchesCandidate, verifyCandidateScope } from "./candidate-sync.mjs";
import { inspectGit } from "./git-workspace.mjs";
import { recheckRestart } from "./invocation.mjs";
import {
  runFix,
  readCloudCandidate,
  runGitOperation,
  runImplement,
  runReview,
  runVerify,
} from "./phase-ops.mjs";
import { isSafeIdentifier, loadPlan } from "./plan.mjs";
import { runPlannerFlow } from "./planner-flow.mjs";
import { currentClock, decideRecovery, waitForRecovery } from "./recovery.mjs";
import {
  defaultDevelopmentStateRoot,
  initializeRun,
  loadRun,
  resolveSafeRunFile,
  updateRun,
} from "./run-state.mjs";
import { ORCELL_DEVELOPMENT_CHECKS } from "./verify.mjs";
import { attachDevelopmentRunLog, writeDevelopmentLog } from "./run-log.mjs";
import { acquireWorkspaceLock } from "./workspace-lock.mjs";
import { preflightCodexCloud } from "./cloud-codex.mjs";

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

function resolveSignal(signal) {
  if (signal !== undefined && signal !== null) {
    return signal;
  }
  try {
    return getSignal();
  } catch {
    return new AbortController().signal;
  }
}

export async function initializeWorkflow(input, signal) {
  signal = resolveSignal(signal);
  const cwd = resolve(input.cwd ?? process.cwd());
  const planPath = resolvePlanPath(cwd, input.planPath);
  const plan = await loadPlan(planPath);
  if (!plan.ok) {
    return plan;
  }
  const settings = normalizeSettings(input.settings ?? {});
  if (settings.requireCodexCloud && !settings.fixture) {
    const preflight = await preflightCodexCloud({
      cwd,
      environmentId: settings.codexEnvironmentId,
      environmentName: settings.cursorEnvironmentName,
      executable: settings.codexExecutable,
    }, signal);
    if (!preflight.ok) return preflight;
  }
  const stateRoot = defaultDevelopmentStateRoot(cwd);
  const inspection = await inspectGit(
    { cwd, remote: settings.remote, remoteBranch: settings.branch },
    signal,
  );
  if (inspection.remoteQuery === "failed") {
    return { ok: false, reason: "remote_unavailable" };
  }
  if (inspection.branch !== settings.branch) return { ok: false, reason: "branch_mismatch" };
  const requestedRunId = blankToNull(input.runId);
  const resumed = await findResumableRun(stateRoot, plan, requestedRunId);
  if (!resumed.ok) {
    return resumed;
  }
  const runId = resumed.runId ?? requestedRunId ?? `run-${randomBytes(6).toString("hex")}`;
  if (!isSafeIdentifier(runId)) {
    return { ok: false, reason: "invalid_run_id" };
  }
  const stateRef = {
    stateRoot,
    planId: plan.plan.planId,
    runId,
    planHash: plan.hash,
  };
  let loaded = await loadRun(stateRef);
  if (!loaded.ok && loaded.reason === "missing") {
    if (!inspection.clean || inspection.headSha !== inspection.remoteSha) {
      return { ok: false, reason: "initial_baseline_mismatch" };
    }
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
  attachDevelopmentRunLog(cwd, runId);
  if (loaded.state.planHash !== plan.hash) {
    return { ok: false, reason: "plan_changed", state: loaded.state };
  }
  if (
    loaded.state.workspace !== null &&
    (loaded.state.workspace !== inspection.canonicalRoot ||
      loaded.state.branch !== inspection.branch)
  ) {
    return { ok: false, reason: "identity_mismatch", state: loaded.state };
  }
  if (loaded.state.status === "completed") {
    return {
      ok: true,
      completed: true,
      context: buildContext({
        cwd,
        planPath,
        plan,
        settings,
        stateRoot,
        runId,
        inspection,
        state: loaded.state,
      }),
    };
  }
  if (loaded.unfinishedIntent) {
    return {
      ok: false,
      reason: "unfinished_intent",
      unfinishedIntent: true,
      state: loaded.state,
    };
  }
  const adopted = await adoptUnconfirmedEnvironmentBase(
    stateRef,
    loaded.state,
    inspection,
    plan,
  );
  if (!adopted.ok) {
    return adopted;
  }
  loaded = adopted;
  return {
    ok: true,
    resumed: resumed.runId !== null,
    context: buildContext({
      cwd,
      planPath,
      plan,
      settings,
      stateRoot,
      runId,
      inspection,
      state: loaded.state,
    }),
  };
}

export function workflowHandle(context) {
  const settings = { ...(context.settings ?? {}) };
  delete settings.clock;
  return {
    cwd: context.cwd,
    planPath: context.planPath,
    runId: context.runId,
    phase: context.state.currentPhase,
    stateRoot: context.stateRoot,
    settings,
  };
}

export async function openWorkflowLease(handle, signal) {
  const plan = await loadPlan(handle.planPath);
  if (!plan.ok) return plan;
  return acquireWorkspaceLock({ cwd: handle.cwd, planId: plan.plan.planId, runId: handle.runId }, signal);
}

export async function reloadWorkflowContext(handle, signal) {
  const plan = await loadPlan(handle.planPath);
  if (!plan.ok) return plan;
  const loaded = await loadRun({
    stateRoot: handle.stateRoot, planId: plan.plan.planId,
    runId: handle.runId, planHash: plan.hash,
  });
  if (!loaded.ok) return loaded;
  attachDevelopmentRunLog(handle.cwd, handle.runId);
  const inspection = await inspectGit({
    cwd: handle.cwd, remote: handle.settings.remote, remoteBranch: handle.settings.branch,
  }, signal);
  if (inspection.remoteQuery === "failed") return { ok: false, reason: "remote_unavailable" };
  if (inspection.canonicalRoot !== loaded.state.workspace ||
      inspection.branch !== loaded.state.branch ||
      handle.settings.branch !== loaded.state.branch) {
    return { ok: false, reason: "identity_mismatch" };
  }
  if (loaded.state.baseSha !== null && inspection.remoteSha !== loaded.state.baseSha &&
      inspection.remoteSha !== loaded.state.candidateSha) {
    return { ok: false, reason: "git_identity_conflict" };
  }
  if (loaded.unfinishedIntent) return { ok: false, reason: "unfinished_intent", state: loaded.state };
  return { ok: true, context: { ...buildContext({
    ...handle, plan, inspection, state: loaded.state,
  }), lockOwnerToken: handle.lockOwnerToken } };
}

export function isPhaseComplete(state, phaseId, phases) {
  return phaseCompleted(state, phaseId, phases);
}

export async function runPlannerStage(context, signal) {
  signal = resolveSignal(signal);
  const planned = await runWithQuota(context, runPlannerFlow, plannerRequest(context), signal);
  return { ...planned, context: await refreshContext(context) };
}

export async function runHumanStage(context, planned, signal) {
  signal = resolveSignal(signal);
  if (planned?.state?.pendingDecision == null && planned?.status !== "decision_request") {
    return { ok: true, skipped: true, context };
  }
  const decided = await resolveHumanDecision(context, planned, signal);
  return { ...decided, context: await refreshContext(context) };
}

export async function runDeveloperStage(context, prompt, extras = {}, signal) {
  signal = resolveSignal(signal);
  const developed = await runWithQuota(context, extras.fix ? runFix : runImplement,
    developerRequest(context, prompt, extras), signal);
  const recovered = await maybeFallback(context, developed, prompt, extras.fix === true ? "fix" : "implement", signal, extras);
  return { ...recovered, context: await refreshContext(context) };
}

export async function runSyncStage(context, developed, signal) {
  signal = resolveSignal(signal);
  const synced = await syncFromDeveloper(context, developed ?? {}, signal);
  return { ...synced, context: await refreshContext(context) };
}

export async function runVerifyStage(context, signal) {
  signal = resolveSignal(signal);
  const confirmed = await confirmCandidateTree(context, signal);
  if (!confirmed.ok) {
    writeDevelopmentLog({
      type: "development.verify",
      ok: false,
      reason: confirmed.reason,
      candidateBranch: confirmed.candidateBranch ?? null,
      candidateSha: confirmed.candidateSha ?? null,
    });
    return { ...confirmed, context: await refreshContext(context) };
  }
  const verified = await runVerify(verifyRequest(context), signal);
  writeDevelopmentLog({
    type: "development.verify",
    ok: verified.ok === true,
    reason: verified.reason ?? null,
    candidateBranch: confirmed.candidateBranch,
    candidateSha: confirmed.candidateSha,
    summary: verified.summary ?? null,
    results: verified.results ?? null,
  });
  return { ...verified, context: await refreshContext(context) };
}

export async function runReviewStage(context, candidateSha, signal) {
  signal = resolveSignal(signal);
  const scope = await checkProtectedScope(context, candidateSha, signal);
  if (!scope.ok) return { ...scope, context };
  const request = reviewerRequest(context, candidateSha);
  const reviewed = await runWithQuota(context, runReview, request, signal);
  return { ...reviewed, context: await refreshContext(context) };
}

export async function runCommitStage(context, signal) {
  signal = resolveSignal(signal);
  if (context.settings.protectController) {
    const candidate = await readCloudCandidate(stateRef(context), context.state);
    if (!candidate.ok) return { ...candidate, context };
    const scope = await checkProtectedScope(context, candidate.candidateSha, signal);
    if (!scope.ok) return { ...scope, context };
  }
  const result = await commitVerified(context, null, signal);
  return { ...result, context: await refreshContext(context) };
}

export async function runPublishStage(context, candidateSha, signal) {
  signal = resolveSignal(signal);
  const { state, inspection } = context;
  if (
    state.currentStage !== "reviewed" || state.reviewVerdict !== "PASS" ||
    state.candidateSha !== candidateSha || inspection.headSha !== candidateSha ||
    !inspection.clean
  ) {
    return { ok: false, reason: "review_required" };
  }
  if (inspection.remoteSha !== state.baseSha && inspection.remoteSha !== candidateSha) {
    return { ok: false, reason: "git_identity_conflict" };
  }
  const scope = await checkProtectedScope(context, candidateSha, signal);
  if (!scope.ok) return { ...scope, context };
  // A completed push is reconciled from History and the exact remote head.
  const pushed = state.history.some((event) => event.phase === state.currentPhase &&
    event.event === "outcome" && event.kind === "git_push" &&
    event.outcome?.result === "completed");
  if (!(pushed && inspection.remoteSha === candidateSha)) {
    const published = await publishCandidate(context, { candidateSha }, signal);
    if (!published.ok) return published;
  }
  const phase = context.plan.plan.phases.find((item) => item.phaseId === state.currentPhase);
  const advanced = await advancePhase(await refreshContext(context), phase, signal);
  return advanced.ok ? { ok: true, candidateSha, context: advanced.context } : advanced;
}

export async function notifyStage(context, kind, message) {
  return notify(context, kind, message);
}

export async function acceptanceStage(context, signal) {
  signal = resolveSignal(signal);
  return finishWorkflow(context, signal);
}

async function adoptUnconfirmedEnvironmentBase(stateRef, state, inspection, plan) {
  const pending = state.pendingAction;
  if (
    state.sessionId !== null ||
    state.baseSha === null ||
    inspection.clean !== true ||
    inspection.remoteSha !== inspection.headSha ||
    state.baseSha === inspection.headSha ||
    pending?.kind !== "agent_invocation" ||
    pending.status !== "outcome" ||
    pending.outcome?.result === "completed" ||
    typeof pending.actionId !== "string" ||
    !(pending.actionId.startsWith("implement-") || pending.actionId.startsWith("fix-"))
  ) {
    return { ok: true, state };
  }
  const stateFile = await resolveSafeRunFile(stateRef, "state.json");
  const verified = await verifyAuditReference({
    path: pending.logRef,
    hash: pending.outcome?.hash,
    invocationId: pending.actionId,
    directory: join(stateFile.directory, "audit"),
  });
  if (
    !verified.ok ||
    verified.record.sessionId !== null ||
    verified.record.failure?.detail !== "environment_unconfirmed"
  ) {
    return { ok: true, state };
  }
  const saved = await readPlannerResult(stateRef);
  if (
    !saved.ok ||
    saved.result.status !== "ready" ||
    saved.result.planHash !== plan.hash ||
    saved.result.phase !== state.currentPhase ||
    state.pendingDecision !== null
  ) {
    return { ok: false, reason: "blocked", detail: "planner_result_invalid", state };
  }
  return updateRun({
    ...stateRef,
    patch: { baseSha: inspection.headSha },
  });
}

async function readPlannerResult(stateRef) {
  try {
    const file = await resolveSafeRunFile(stateRef, "planner-result.json");
    const result = JSON.parse(await readFile(file.path, "utf8"));
    if (result === null || typeof result !== "object") {
      return { ok: false };
    }
    return { ok: true, result };
  } catch {
    return { ok: false };
  }
}

async function refreshContext(context) {
  const loaded = await loadRun(stateRef(context));
  if (!loaded.ok) throw new Error("Cannot reload checkpoint: " + loaded.reason);
  return { ...context, state: loaded.state };
}

async function finishWorkflow(context, signal) {
  await notify(context, "Workflow Completed", "All phases completed. Waiting for final human acceptance.");
  const decision = await askDecision(context, {
    decisionId: `accept-${context.runId}`,
    phase: context.state.currentPhase,
    question: "Accept the completed development workflow?",
    options: ["accept", "reject"],
    recommendation: "accept",
    evidence: "All planned phases finished local verification and static review.",
    independentWork: "No further implementation is pending.",
  }, signal);
  if (decision.status !== "answered" || decision.answer !== "accept") {
    return {
      ok: false,
      reason: decision.status === "answered" ? "acceptance_rejected" : "pending_decision",
      decision,
    };
  }
  const completed = await updateRun({
    ...stateRef(context),
    patch: { status: "completed", currentStage: "accepted", failureReason: null },
  });
  return {
    ok: completed.ok,
    status: completed.ok ? "completed" : "blocked",
    context: { ...context, state: completed.ok ? completed.state : context.state },
  };
}

async function maybeFallback(context, result, prompt, operation, signal, extras) {
  if (!result.ok && ["long_wait", "unknown_recovery_time", "quota_pause"].includes(result.reason)) {
    const policy = context.settings.providerSwitch;
    if (policy === "fallback" && context.settings.fallbackProvider) {
      return startFallbackSession(context, prompt, operation, signal, extras);
    }
    if (policy === "ask-human") {
      const decision = await askDecision(context, {
        decisionId: `provider-${context.runId}-${Date.now()}`,
        phase: context.state.currentPhase,
        question: "The current provider is unavailable. Switch provider?",
        options: ["wait", "fallback", "stop"],
        recommendation: "wait",
        evidence: result.reason,
        independentWork: "No provider switch happens unless you choose fallback.",
      }, signal);
      if (decision.answer === "fallback") {
        return startFallbackSession(context, prompt, operation, signal, extras);
      }
    }
  }
  return result;
}

async function startFallbackSession(context, prompt, operation, signal, extras) {
  const resumed = await updateRun({
    ...stateRef(context),
    patch: { status: "running", resumeAt: null, failureReason: null },
  });
  if (!resumed.ok) return resumed;
  const fallback = {
    ...context,
    settings: {
      ...context.settings,
      developerProvider: context.settings.fallbackProvider,
      developerModel: context.settings.fallbackModel,
    },
  };
  const evidence = await persistedFallbackPrompt(context, prompt);
  return runWithQuota(fallback, operation === "fix" ? runFix : runImplement,
    developerRequest(fallback, evidence, { source: extras.source, sessionId: undefined, recovery: true }), signal);
}

async function persistedFallbackPrompt(context, prompt) {
  const loaded = await loadRun(stateRef(context));
  const history = loaded.ok
    ? loaded.state.history.map((event) => `${event.event}:${event.actionId ?? ""}:${event.kind ?? ""}`).join("\n")
    : "";
  return [
    prompt,
    "Provider changed. Start a new session from persisted evidence.",
    "Do not resume the previous provider session.",
    `Candidate SHA: ${loaded.ok ? loaded.state.candidateSha ?? "none" : "none"}`,
    "----- BEGIN HISTORY -----",
    history,
    "----- END HISTORY -----",
  ].join("\n");
}

// Keep one wait policy for initial planning, decisions, repairs, consultations and review.
// A retry re-enters the same operation so it rechecks Git, evidence and session identity.
async function runWithQuota(context, operation, request, signal) {
  const clock = context.settings.clock ?? currentClock();
  const limit = Math.min(FIVE_HOURS_MS, context.settings.shortWaitMs ?? FIVE_HOURS_MS);
  let retries = 0;
  while (true) {
    const result = await operation({ ...request, clock, workflowQuota: true, retry: retries > 0 }, signal);
    if (result.ok || (result.reason !== "resume_wait" &&
        !["quota_exhausted", "rate_limited"].includes(result.failure?.kind))) return result;
    const state = result.state;
    const action = state?.pendingAction;
    if (action?.kind !== "agent_invocation" || action.status !== "outcome" ||
        action.outcome?.result !== "failed") return result;
    const file = await resolveSafeRunFile(stateRef(context), "state.json");
    const audit = await verifyAuditReference({
      path: action.logRef, hash: action.outcome.hash, invocationId: action.actionId,
      directory: join(file.directory, "audit"),
    });
    if (!audit.ok) return { ok: false, reason: "audit_unverified", state };
    const failure = audit.record.failure;
    if (!["quota_exhausted", "rate_limited"].includes(failure?.kind)) return result;
    // decideRecovery accepts an inclusive millisecond threshold.
    const decision = decideRecovery({
      now: clock.now(), failure, shortWaitMs: limit - 1,
      attempt: retries, maxAttempts: context.settings.maxAttempts - 1,
      safeToRetry: true, previousInvocationComplete: true,
      budgetExhausted: state.budget?.remaining === 0 ||
        (state.budget?.maxAttempts != null && state.attempts >= state.budget.maxAttempts),
    });
    if (decision.action !== "wait" && decision.action !== "retry") {
      return pauseQuota(context, failure, decision);
    }
    if (decision.action === "wait") {
      const waiting = await updateRun({
        ...stateRef(context),
        patch: { status: "paused", failureReason: failure.kind, resumeAt: decision.retryAt },
      });
      if (!waiting.ok) return waiting;
      const waited = await diagnose("quotaWait", { state: waiting.state, retryAt: decision.retryAt },
        () => waitForRecovery({ waitMs: Math.max(0, Date.parse(decision.retryAt) - clock.now()), clock }, signal));
      if (!waited.ok) return waited;
    }
    const resumed = await updateRun({
      ...stateRef(context),
      patch: { status: "running", resumeAt: null, failureReason: null },
    });
    if (!resumed.ok) return resumed;
    retries++;
  }
}

async function pauseQuota(context, failure, decision) {
  const retryAt = failure.retryAt ?? null;
  const paused = await updateRun({
    ...stateRef(context),
    patch: {
      status: "paused",
      failureReason: decision.reason ?? "unknown_recovery_time",
      resumeAt: retryAt,
    },
  });
  return paused.ok ? { ok: false, reason: decision.reason ?? "quota_pause", failure, state: paused.state, resumeAt: retryAt } : paused;
}

async function confirmCandidateTree(context, signal) {
  const candidate = await readCloudCandidate(stateRef(context), context.state);
  if (!candidate.ok) return candidate;
  const fetched = await synchronizeCandidateFetch(context, candidate, signal);
  if (!fetched.ok) return fetched;
  const scope = await checkProtectedScope(context, candidate.candidateSha, signal);
  if (!scope.ok) return scope;
  const matches = await workingTreeMatchesCandidate(context.cwd, candidate.candidateSha, signal);
  if (!matches) {
    return {
      ok: false,
      reason: "candidate_mismatch",
      candidateBranch: candidate.candidateBranch,
      candidateSha: candidate.candidateSha,
    };
  }
  return { ok: true, candidateBranch: candidate.candidateBranch, candidateSha: candidate.candidateSha };
}

async function checkProtectedScope(context, candidateSha, signal) {
  if (!context.settings.protectController) return { ok: true };
  return verifyCandidateScope({
    cwd: context.cwd, baseSha: context.state.baseSha, candidateSha, planPath: context.planPath,
  }, signal);
}

async function synchronizeCandidateFetch(context, candidate, signal) {
  const { runProcess } = await import("./process.mjs");
  const fetched = await runProcess({
    executable: "git",
    args: ["-C", context.cwd, "fetch", "--no-tags", context.settings.remote ?? "origin",
      `refs/heads/${candidate.candidateBranch}`],
    cwd: context.cwd,
    prompt: null,
    signal,
  });
  if (!fetched.ok || fetched.exitCode !== 0) {
    return { ok: false, reason: "candidate_fetch_failed", candidateBranch: candidate.candidateBranch };
  }
  const resolved = await runProcess({
    executable: "git",
    args: ["-C", context.cwd, "rev-parse", "--verify", "FETCH_HEAD^{commit}"],
    cwd: context.cwd,
    prompt: null,
    signal,
  });
  const fetchedSha = resolved.stdout?.trim().toLowerCase();
  if (!resolved.ok || resolved.exitCode !== 0 || fetchedSha !== candidate.candidateSha) {
    return {
      ok: false,
      reason: "git_identity_conflict",
      candidateBranch: candidate.candidateBranch,
      candidateSha: candidate.candidateSha,
    };
  }
  return { ok: true };
}

async function syncFromDeveloper(context, developed, signal) {
  const candidate = await readCloudCandidate(stateRef(context), context.state);
  if (!candidate.ok) return candidate;
  return synchronizeCandidate({
    cwd: context.cwd,
    remote: context.settings.remote,
    remoteBranch: context.settings.branch,
    candidateBranch: candidate.candidateBranch,
    expectedCandidateSha: candidate.candidateSha,
    expectedFormalRemoteSha: context.state.baseSha,
    protectController: context.settings.protectController,
    planPath: context.planPath,
    lockOwnerToken: context.lockOwnerToken,
    state: stateRef(context),
  }, signal);
}

async function commitVerified(context, verified, signal) {
  if (context.state.candidateSha !== null &&
      context.inspection.headSha === context.state.candidateSha &&
      context.inspection.clean) {
    return { ok: true, reused: true, candidateSha: context.state.candidateSha };
  }
  const files = await changedFiles(context.cwd, signal);
  if (files.length === 0) {
    return { ok: false, reason: "no_candidate_changes" };
  }
  const staged = await runGitOperation(
    gitRequest(context, {
      kind: "git_stage",
      files,
      expectedHead: (await inspectGit({ cwd: context.cwd }, signal)).headSha,
    }),
    signal,
  );
  if (!staged.ok) {
    return staged;
  }
  const restaged = await runVerify(verifyRequest(context), signal);
  if (!restaged.ok) {
    return restaged;
  }
  return runGitOperation(
    gitRequest(context, {
      kind: "git_commit",
      message: `phase ${context.state.currentPhase}`,
      evidence: restaged.evidence,
      expectedHead: (await inspectGit({ cwd: context.cwd }, signal)).headSha,
      files,
    }),
    signal,
  );
}

async function publishCandidate(context, committed, signal) {
  const inspection = await inspectGit(
    { cwd: context.cwd, remote: context.settings.remote, remoteBranch: context.settings.branch },
    signal,
  );
  return runGitOperation(
    gitRequest(context, {
      kind: "git_push",
      candidateSha: committed.candidateSha,
      expectedHead: inspection.headSha,
      expectedRemoteSha: context.state.baseSha,
    }),
    signal,
  );
}

async function resolveHumanDecision(context, planned, signal) {
  await notify(context, "Human Decision Request", planned.decision?.question ?? "A decision is required.");
  const answered = await askDecision(context, {
    decisionId: planned.state.pendingDecision.decisionId,
    phase: planned.state.currentPhase,
    question: planned.decision?.question ?? "Choose an option.",
    options: planned.decision?.options ?? [],
    recommendation: planned.decision?.recommendation ?? "",
    evidence: planned.decision?.evidence ?? "",
    independentWork: planned.decision?.independentWork ?? "",
  }, signal);
  if (answered.status !== "answered") {
    return { ok: false, reason: "pending_decision", decision: answered };
  }
  return runWithQuota(context, runPlannerFlow, { ...plannerRequest(context), restart: true, deferHuman: false }, signal);
}

async function askDecision(context, decision, signal) {
  const statePath = (await resolveSafeRunFile(stateRef(context), `${decision.decisionId}.json`)).path;
  await persistPendingDecision(statePath, decision);
  if (context.settings.human === "discord") {
    await discordStep({
      action: "notify",
      kind: "Human Decision Request",
      ...decision,
    });
    const discord = await discordStep({
      action: "answer",
      ...decision,
      statePath,
    });
    return discord;
  }
  return askHuman({ ...decision, statePath });
}

async function persistPendingDecision(statePath, decision) {
  try {
    await readFile(statePath, "utf8");
  } catch (error) {
    if (!(error && typeof error === "object" && error.code === "ENOENT")) {
      throw error;
    }
    const now = new Date().toISOString();
    await writeFile(
      statePath,
      `${JSON.stringify({
        decisionId: decision.decisionId,
        phase: decision.phase,
        question: decision.question,
        options: decision.options ?? [],
        recommendation: decision.recommendation ?? "",
        evidence: decision.evidence ?? "",
        independentWork: decision.independentWork ?? "",
        status: "pending",
        answer: null,
        createdAt: now,
        updatedAt: now,
        answeredAt: null,
      }, null, 2)}\n`,
    );
  }
}

async function notify(context, kind, message) {
  if (context.settings.human !== "discord" && context.settings.notifyDiscord !== true) {
    return { ok: true, skipped: true };
  }
  return discordStep({ action: "notify", kind, message, phase: context.state?.currentPhase });
}

async function findResumableRun(stateRoot, plan, requestedRunId) {
  const planDir = join(stateRoot, plan.plan.planId);
  let entries = [];
  try {
    entries = await readdir(planDir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { ok: true, runId: requestedRunId };
    }
    return { ok: false, reason: "state_unreadable" };
  }
  const unfinished = [];
  const completed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeIdentifier(entry.name)) {
      continue;
    }
    const loaded = await loadRun({
      stateRoot,
      planId: plan.plan.planId,
      runId: entry.name,
      planHash: plan.hash,
    });
    if (!loaded.ok) {
      if (requestedRunId === entry.name || requestedRunId === null) {
        return loaded;
      }
      continue;
    }
    if (loaded.state.planHash !== plan.hash) {
      if (requestedRunId === entry.name || requestedRunId === null) {
        return { ok: false, reason: "plan_changed", state: loaded.state };
      }
      continue;
    }
    if (loaded.state.status !== "completed") {
      unfinished.push(loaded.state);
    } else {
      completed.push(loaded.state);
    }
  }
  if (requestedRunId !== null) {
    return { ok: true, runId: requestedRunId };
  }
  if (unfinished.length > 1) {
    return { ok: false, reason: "run_ambiguous" };
  }
  if (unfinished.length === 1) {
    return { ok: true, runId: unfinished[0].runId };
  }
  if (completed.length > 1) return { ok: false, reason: "run_ambiguous" };
  if (completed.length === 1) {
    return { ok: true, runId: completed[0].runId };
  }
  return { ok: true, runId: null };
}

function plannerRequest(context) {
  return {
    cwd: context.cwd,
    planPath: context.planPath,
    stateRoot: context.stateRoot,
    runId: context.runId,
    lockOwnerToken: context.lockOwnerToken,
    provider: context.settings.plannerProvider,
    model: context.settings.plannerModel,
    budget: context.settings.budget,
    remote: context.settings.remote,
    remoteBranch: context.settings.branch,
    deferHuman: true,
    quality: true,
    clock: context.settings.clock,
  };
}

function developerRequest(context, prompt, extras = {}) {
  return {
    quality: true,
    askOwner: (decision, signal) => askDecision(context, decision, signal),
    cwd: context.cwd,
    planPath: context.planPath,
    stateRoot: context.stateRoot,
    runId: context.runId,
    lockOwnerToken: context.lockOwnerToken,
    maxAttempts: context.settings.maxAttempts,
    provider: context.settings.developerProvider,
    model: context.settings.developerModel,
    budget: context.settings.budget,
    prompt,
    cloud: true,
    fixture: context.settings.fixture === true,
    environmentName: context.settings.cursorEnvironmentName,
    environmentId: context.settings.codexEnvironmentId,
    repositoryUrl: context.settings.repositoryUrl,
    startingRef: context.settings.branch,
    remote: context.settings.remote,
    remoteBranch: context.settings.branch,
    pollMs: context.settings.pollMs,
    clock: context.settings.clock,
    apiKey: context.settings.apiKey,
    baseUrl: context.settings.baseUrl,
    executable: context.settings.codexExecutable,
    ...extras,
  };
}

function verifyRequest(context) {
  return {
    cwd: context.cwd,
    planPath: context.planPath,
    stateRoot: context.stateRoot,
    runId: context.runId,
    lockOwnerToken: context.lockOwnerToken,
    commands: context.settings.commands ?? ORCELL_DEVELOPMENT_CHECKS,
    isolated: false,
    remote: context.settings.remote,
    remoteBranch: context.settings.branch,
  };
}

function reviewerRequest(context, candidateSha) {
  return {
    quality: true,
    askOwner: (decision, signal) => askDecision(context, decision, signal),
    cwd: context.cwd,
    planPath: context.planPath,
    stateRoot: context.stateRoot,
    runId: context.runId,
    lockOwnerToken: context.lockOwnerToken,
    maxAttempts: context.settings.maxAttempts,
    provider: context.settings.reviewerProvider,
    model: context.settings.reviewerModel,
    budget: context.settings.budget,
    prompt: "Review only the active phase against the controller-supplied contract.",
    candidateSha,
    remote: context.settings.remote,
    remoteBranch: context.settings.branch,
  };
}

function gitRequest(context, extras) {
  return {
    cwd: context.cwd,
    planPath: context.planPath,
    stateRoot: context.stateRoot,
    runId: context.runId,
    lockOwnerToken: context.lockOwnerToken,
    remote: context.settings.remote,
    remoteBranch: context.settings.branch,
    authorization: {
      granted: true,
      workspace: context.inspection.canonicalRoot,
      branch: context.settings.branch,
      baseSha: extras.expectedHead,
      allowedFiles: extras.files ?? [],
      remote: context.settings.remote,
      remoteBranch: context.settings.branch,
      operations: ["stage", "commit", "push"],
    },
    ...extras,
  };
}

function stateRef(context) {
  return {
    stateRoot: context.stateRoot,
    planId: context.plan.plan.planId,
    runId: context.runId,
    planHash: context.plan.hash,
  };
}

function buildContext(input) {
  return {
    cwd: input.cwd,
    planPath: input.planPath,
    plan: input.plan,
    settings: input.settings,
    stateRoot: input.stateRoot,
    runId: input.runId,
    inspection: input.inspection,
    state: input.state,
    completed: input.state.status === "completed",
  };
}

function normalizeSettings(settings) {
  return {
    plannerProvider: settings.plannerProvider ?? "codex",
    plannerModel: settings.plannerModel,
    developerProvider: settings.developerProvider ?? "codex",
    developerModel: settings.developerModel,
    reviewerProvider: settings.reviewerProvider ?? "codex",
    reviewerModel: settings.reviewerModel,
    fallbackProvider: settings.fallbackProvider ?? null,
    fallbackModel: settings.fallbackModel ?? null,
    providerSwitch: settings.providerSwitch ?? "wait",
    budget: settings.budget ?? { limit: 12, remaining: 12, maxAttempts: 6 },
    maxFixRounds: settings.maxFixRounds ?? 2,
    maxAttempts: settings.maxAttempts ?? 3,
    shortWaitMs: settings.shortWaitMs ?? FIVE_HOURS_MS,
    remote: settings.remote ?? "origin",
    branch: settings.branch ?? "main",
    cursorEnvironmentName: settings.cursorEnvironmentName ?? "Orcell",
    codexEnvironmentId: settings.codexEnvironmentId ?? "",
    requireCodexCloud: settings.requireCodexCloud === true,
    protectController: settings.protectController === true,
    repositoryUrl: settings.repositoryUrl,
    candidateBranch: settings.candidateBranch,
    human: settings.human ?? "discord",
    notifyDiscord: settings.notifyDiscord === true,
    commands: settings.commands,
    fixture: settings.fixture === true,
    pollMs: settings.pollMs ?? 1_000,
    clock: settings.clock,
    apiKey: settings.fixture === true ? settings.apiKey : undefined,
    baseUrl: settings.fixture === true ? settings.baseUrl : undefined,
    codexExecutable: settings.codexExecutable,
  };
}

function resolvePlanPath(cwd, planPath) {
  if (typeof planPath !== "string" || planPath.trim() === "") {
    throw new Error("planPath is required");
  }
  return isAbsolute(planPath) ? planPath : resolve(cwd, planPath);
}

function blankToNull(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function phaseCompleted(state, phaseId, phases) {
  const currentIndex = phases.findIndex((phase) => phase.phaseId === state.currentPhase);
  const targetIndex = phases.findIndex((phase) => phase.phaseId === phaseId);
  return currentIndex > targetIndex ||
    (currentIndex === targetIndex &&
      ["published", "accepted"].includes(state.currentStage));
}

async function changedFiles(cwd, signal) {
  const inspection = await inspectGit({ cwd }, signal);
  return [...new Set([...inspection.staged, ...inspection.unstaged, ...inspection.untracked])];
}

async function advancePhase(context, phase, signal) {
  const phases = context.plan.plan.phases;
  const index = phases.findIndex((item) => item.phaseId === phase.phaseId);
  const next = phases[index + 1];
  const inspection = await inspectGit(
    { cwd: context.cwd, remote: context.settings.remote, remoteBranch: context.settings.branch },
    signal,
  );
  const patch = {
    currentStage: next ? "planning" : "published",
    status: "running",
    baseSha: inspection.headSha,
    candidateSha: null,
    testEvidence: null,
    reviewVerdict: null,
  };
  if (next) {
    patch.currentPhase = next.phaseId;
    patch.sessionId = null;
    patch.agent = null;
  }
  const updated = await updateRun({
    ...stateRef(context),
    patch,
  });
  if (!updated.ok) {
    return updated;
  }
  return {
    ok: true,
    context: {
      ...context,
      inspection,
      state: updated.state,
    },
  };
}

export async function recheckWorkflowRestart(context, signal) {
  signal = resolveSignal(signal);
  const lock = await acquireWorkspaceLock(
    { cwd: context.cwd, planId: context.plan.plan.planId, runId: context.runId },
    signal,
  );
  if (!lock.ok) {
    return lock;
  }
  try {
    return await recheckRestart(
      {
        cwd: context.cwd,
        remote: context.settings.remote,
        remoteBranch: context.settings.branch,
        lockOwnerToken: lock.lock.ownerToken,
        state: stateRef(context),
      },
      signal,
    );
  } finally {
    await lock.release();
  }
}
