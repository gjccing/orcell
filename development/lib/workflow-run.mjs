import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { getSignal } from "orcell/runtime";
import askHuman from "../steps/ask-human.mjs";
import discordStep from "../steps/discord.mjs";
import { synchronizeCandidate } from "./candidate-sync.mjs";
import { inspectGit } from "./git-workspace.mjs";
import { recheckRestart } from "./invocation.mjs";
import {
  runFix,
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
import { acquireWorkspaceLock } from "./workspace-lock.mjs";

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
  await loadDotEnv(cwd);
  const planPath = resolvePlanPath(cwd, input.planPath);
  const plan = await loadPlan(planPath);
  if (!plan.ok) {
    return plan;
  }
  const settings = normalizeSettings(input.settings ?? {});
  const stateRoot = defaultDevelopmentStateRoot(cwd);
  const inspection = await inspectGit(
    { cwd, remote: settings.remote, remoteBranch: settings.branch },
    signal,
  );
  if (inspection.remoteQuery === "failed") {
    return { ok: false, reason: "remote_unavailable" };
  }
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
    stateRoot: context.stateRoot,
    settings,
  };
}

export async function reloadWorkflowContext(handle, signal) {
  return initializeWorkflow(
    {
      cwd: handle.cwd,
      planPath: handle.planPath,
      runId: handle.runId,
      settings: handle.settings,
    },
    signal,
  );
}

export function isPhaseComplete(state, phaseId, phases) {
  return phaseCompleted(state, phaseId, phases);
}

export async function runPlannerStage(context, signal) {
  signal = resolveSignal(signal);
  const planned = await runPlannerFlow(plannerRequest(context), signal);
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
  const developed = extras.fix === true
    ? await runFix(developerRequest(context, prompt, extras), signal)
    : await runImplement(developerRequest(context, prompt, extras), signal);
  const recovered = await maybeFallback(context, developed, prompt, extras.fix === true ? "fix" : "implement", signal);
  if (recovered.ok && recovered.candidateBranch) {
    await writeCandidateBranch(context, recovered.candidateBranch);
  }
  return { ...recovered, context: await refreshContext(context) };
}

export async function runSyncStage(context, developed, signal) {
  signal = resolveSignal(signal);
  const synced = await syncFromDeveloper(context, developed ?? {}, signal);
  return { ...synced, context: await refreshContext(context) };
}

export async function runVerifyStage(context, signal) {
  signal = resolveSignal(signal);
  const verified = await runVerify(verifyRequest(context), signal);
  return { ...verified, context: await refreshContext(context) };
}

export async function runReviewStage(context, candidateSha, signal) {
  signal = resolveSignal(signal);
  const reviewed = await runReview(reviewerRequest(context, candidateSha), signal);
  return { ...reviewed, context: await refreshContext(context) };
}

export async function runPublishStage(context, verified, signal) {
  signal = resolveSignal(signal);
  const committed = await commitVerified(context, verified, signal);
  if (!committed.ok) {
    return committed;
  }
  const reviewed = await runReviewStage(context, committed.candidateSha, signal);
  if (!(reviewed.ok && reviewed.verdict === "PASS")) {
    return { ...reviewed, committed };
  }
  const published = await publishCandidate(context, committed, signal);
  if (!published.ok) {
    return { ...published, candidateSha: committed.candidateSha };
  }
  const phase = context.plan.plan.phases.find((item) => item.phaseId === context.state.currentPhase);
  const advanced = phase
    ? await advancePhase(await refreshContext(context), phase, signal)
    : { ok: true, context: await refreshContext(context) };
  if (!advanced.ok) {
    return advanced;
  }
  return {
    ...published,
    candidateSha: committed.candidateSha,
    context: advanced.context,
  };
}

export async function notifyStage(context, kind, message) {
  return notify(context, kind, message);
}

export async function acceptanceStage(context, signal) {
  signal = resolveSignal(signal);
  return finishWorkflow(context, signal);
}

async function refreshContext(context) {
  const loaded = await loadRun(stateRef(context));
  return loaded.ok ? { ...context, state: loaded.state } : context;
}

export async function runPhaseLoop(context, signal) {
  signal = resolveSignal(signal);
  if (context.completed === true || context.state?.status === "completed") {
    return { ok: true, status: "completed", reused: true, context };
  }
  const phases = context.plan.plan.phases;
  let current = context;
  for (const phase of phases) {
    const loaded = await loadRun(stateRef(current));
    if (!loaded.ok) {
      return loaded;
    }
    if (phaseCompleted(loaded.state, phase.phaseId, phases)) {
      continue;
    }
    if (
      loaded.state.currentPhase !== phase.phaseId &&
      !phaseReached(loaded.state, phase.phaseId, phases)
    ) {
      const advanced = await updateRun({
        ...stateRef(current),
        patch: { currentPhase: phase.phaseId, currentStage: "planning", status: "running" },
      });
      if (!advanced.ok) {
        return advanced;
      }
    }
    const outcome = await runOnePhase(current, phase, signal);
    if (!outcome.ok) {
      return outcome;
    }
    current = outcome.context;
  }
  return finishWorkflow(current, signal);
}

export async function runOnePhase(context, phase, signal) {
  signal = resolveSignal(signal);
  context = await refreshInspection(context, signal);
  let planned = await runPlannerFlow(plannerRequest(context), signal);
  if (planned.reason === "pending_decision" || planned.state?.pendingDecision) {
    const decided = await resolveHumanDecision(context, planned, signal);
    if (!decided.ok) {
      return decided;
    }
    planned = decided;
  }
  if (!planned.ok) {
    return handleStop(context, planned, "Human Decision Request", signal);
  }

  let prompt = planned.prompt;
  if (typeof prompt !== "string" || prompt.trim() === "") {
    const reloaded = await runPlannerFlow(plannerRequest(context), signal);
    if (!reloaded.ok || typeof reloaded.prompt !== "string") {
      return handleStop(context, reloaded.ok ? { ok: false, reason: "missing_prompt" } : reloaded, "Blocked", signal);
    }
    prompt = reloaded.prompt;
  }

  let developed = await runImplement(developerRequest(context, prompt), signal);
  developed = await maybeFallback(context, developed, prompt, "implement", signal);
  if (!developed.ok) {
    return handleStop(context, developed, developed.reason === "quota_exhausted" || developed.reason === "quota_pause" || developed.reason === "long_wait" || developed.reason === "unknown_recovery_time" ? "Quota Pause" : "Blocked", signal);
  }
  if (developed.candidateBranch) {
    await writeCandidateBranch(context, developed.candidateBranch, developed.candidateSha);
  }

  const synced = await syncFromDeveloper(context, developed, signal);
  if (!synced.ok) {
    return handleStop(context, synced, "Blocked", signal);
  }

  let verified = await runVerify(verifyRequest(context), signal);
  let reviewed = null;
  let rounds = 0;
  while (rounds <= context.settings.maxFixRounds) {
    if (!verified.ok) {
      if (rounds >= context.settings.maxFixRounds) {
        return handleStop(context, verified, "Blocked", signal);
      }
      const fixed = await runFix(developerRequest(context, prompt, { source: "verification" }), signal);
      const recovered = await maybeFallback(context, fixed, prompt, "fix", signal);
      if (!recovered.ok) {
        return handleStop(context, recovered, "Blocked", signal);
      }
      if (recovered.candidateBranch) {
        await writeCandidateBranch(context, recovered.candidateBranch, recovered.candidateSha);
      }
      const resynced = await syncFromDeveloper(context, recovered, signal);
      if (!resynced.ok) {
        return handleStop(context, resynced, "Blocked", signal);
      }
      verified = await runVerify(verifyRequest(context), signal);
      rounds += 1;
      continue;
    }

    const committed = await commitVerified(context, verified, signal);
    if (!committed.ok) {
      return handleStop(context, committed, "Blocked", signal);
    }
    reviewed = await runReview(
      reviewerRequest(context, committed.candidateSha),
      signal,
    );
    if (reviewed.ok && reviewed.verdict === "PASS") {
      const published = await publishCandidate(context, committed, signal);
      if (!published.ok) {
        return handleStop(context, published, "Blocked", signal);
      }
      const advanced = await advancePhase(context, phase, signal);
      if (!advanced.ok) {
        return advanced;
      }
      return {
        ok: true,
        phase: phase.phaseId,
        candidateSha: committed.candidateSha,
        context: advanced.context,
      };
    }
    if (reviewed.verdict !== "CHANGES_REQUESTED") {
      return handleStop(context, reviewed, "Blocked", signal);
    }
    if (rounds >= context.settings.maxFixRounds) {
      return handleStop(context, reviewed, "Blocked", signal);
    }
    const fixed = await runFix(developerRequest(context, prompt, { source: "review" }), signal);
    const recovered = await maybeFallback(context, fixed, prompt, "fix", signal);
    if (!recovered.ok) {
      return handleStop(context, recovered, "Blocked", signal);
    }
    if (recovered.candidateBranch) {
      await writeCandidateBranch(context, recovered.candidateBranch, recovered.candidateSha);
    }
    const resynced = await syncFromDeveloper(context, recovered, signal);
    if (!resynced.ok) {
      return handleStop(context, resynced, "Blocked", signal);
    }
    verified = await runVerify(verifyRequest(context), signal);
    rounds += 1;
  }
  return handleStop(context, { ok: false, reason: "fix_limit" }, "Blocked", signal);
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
    status: "completed",
    context: { ...context, state: completed.ok ? completed.state : context.state },
  };
}

async function maybeFallback(context, result, prompt, operation, signal) {
  if (result.ok) {
    return result;
  }
  const failure = result.failure ?? { kind: result.reason, retryAt: result.resumeAt ?? null };
  if (failure.kind === "quota_exhausted" || failure.kind === "rate_limited" || result.reason === "resume_wait") {
    const recovered = await handleQuota(context, result, signal);
    if (recovered.retry === true) {
      return operation === "fix"
        ? runFix({ ...developerRequest(context, prompt, { source: "verification" }), retry: true }, signal)
        : runImplement({ ...developerRequest(context, prompt), retry: true }, signal);
    }
    if (recovered.ok !== true) {
      const policy = context.settings.providerSwitch;
      if (policy === "fallback" && context.settings.fallbackProvider) {
        return startFallbackSession(context, prompt, operation, signal);
      }
      if (policy === "ask-human") {
        const decision = await askDecision(context, {
          decisionId: `provider-${context.runId}-${Date.now()}`,
          phase: context.state.currentPhase,
          question: "The current provider is unavailable. Switch provider?",
          options: ["wait", "fallback", "stop"],
          recommendation: "wait",
          evidence: recovered.reason ?? result.reason,
          independentWork: "No provider switch happens unless you choose fallback.",
        }, signal);
        if (decision.answer === "fallback") {
          return startFallbackSession(context, prompt, operation, signal);
        }
      }
    }
    return recovered.ok === false ? recovered : result;
  }
  return result;
}

async function startFallbackSession(context, prompt, operation, signal) {
  await updateRun({
    ...stateRef(context),
    patch: { status: "running", resumeAt: null, failureReason: null },
  });
  const fallback = {
    ...context,
    settings: {
      ...context.settings,
      developerProvider: context.settings.fallbackProvider,
      developerModel: context.settings.fallbackModel,
    },
  };
  const evidence = await persistedFallbackPrompt(context, prompt);
  if (operation === "fix") {
    return runFix(
      developerRequest(fallback, evidence, {
        source: "verification",
        sessionId: undefined,
        recovery: true,
      }),
      signal,
    );
  }
  return runImplement(
    developerRequest(fallback, evidence, { sessionId: undefined, recovery: true }),
    signal,
  );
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

async function handleQuota(context, result, signal) {
  const retryAt = result.failure?.retryAt ?? result.resumeAt ?? result.state?.resumeAt ?? null;
  const clock = context.settings.clock ?? currentClock();
  const decision = decideRecovery({
    now: clock.now(),
    failure: {
      kind: result.failure?.kind ?? "quota_exhausted",
      retryAt,
    },
    shortWaitMs: context.settings.shortWaitMs ?? FIVE_HOURS_MS,
    attempt: result.state?.attempts ?? 0,
    maxAttempts: context.settings.maxAttempts,
    safeToRetry: true,
    previousInvocationComplete: true,
  });
  if (
    (decision.action === "wait" || decision.action === "retry") &&
    (decision.waitMs ?? 0) <= (context.settings.shortWaitMs ?? FIVE_HOURS_MS)
  ) {
    if ((decision.waitMs ?? 0) > 0) {
      await waitForRecovery({ waitMs: decision.waitMs, clock: context.settings.clock ?? currentClock() }, signal);
    }
    await updateRun({
      ...stateRef(context),
      patch: { status: "running", resumeAt: null, failureReason: null },
    });
    return { ok: true, retry: true };
  }
  await notify(
    context,
    "Quota Pause",
    `Quota recovery is ${retryAt ?? "unknown"}. Restart the same command after the confirmed reset time.`,
  );
  await updateRun({
    ...stateRef(context),
    patch: {
      status: "paused",
      failureReason: decision.reason ?? "unknown_recovery_time",
      resumeAt: retryAt,
    },
  });
  return { ok: false, reason: decision.reason ?? "quota_pause", resumeAt: retryAt };
}

async function syncFromDeveloper(context, developed, signal) {
  const branch =
    developed.candidateBranch ??
    (await readCandidateBranch(context)) ??
    context.settings.candidateBranch;
  if (typeof branch !== "string" || branch.trim() === "") {
    return { ok: false, reason: "candidate_branch_missing" };
  }
  await writeCandidateBranch(context, branch);
  const previous = await readCandidateRecord(context);
  return synchronizeCandidate(
    {
      cwd: context.cwd,
      remote: context.settings.remote,
      remoteBranch: context.settings.branch,
      candidateBranch: branch,
      previousCandidateSha: previous?.sha,
      expectedFormalRemoteSha: context.inspection.remoteSha,
      state: stateRef(context),
    },
    signal,
  ).then(async (synced) => {
    if (synced.ok && synced.candidateSha) {
      await writeCandidateBranch(context, branch, synced.candidateSha);
    }
    return synced;
  });
}

async function commitVerified(context, verified, signal) {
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
      expectedRemoteSha: inspection.remoteSha,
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
  return runPlannerFlow({ ...plannerRequest(context), restart: true, deferHuman: false }, signal);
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
    if (discord.status === "answered") {
      return discord;
    }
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
    const { writeFile } = await import("node:fs/promises");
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

async function handleStop(context, result, kind, signal) {
  await notify(context, kind === "Blocked" ? "Blocked" : kind, result.reason ?? "stopped");
  if (kind === "Workflow Failure" || result.reason === "failed") {
    await notify(context, "Workflow Failure", result.reason ?? "failed");
  }
  return result;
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
      if (requestedRunId === entry.name) {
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
    provider: context.settings.plannerProvider,
    model: context.settings.plannerModel,
    budget: context.settings.budget,
    remote: context.settings.remote,
    remoteBranch: context.settings.branch,
    deferHuman: true,
    clock: context.settings.clock,
  };
}

function developerRequest(context, prompt, extras = {}) {
  return {
    cwd: context.cwd,
    planPath: context.planPath,
    stateRoot: context.stateRoot,
    runId: context.runId,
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
    commands: context.settings.commands ?? ORCELL_DEVELOPMENT_CHECKS,
    remote: context.settings.remote,
    remoteBranch: context.settings.branch,
  };
}

function reviewerRequest(context, candidateSha) {
  return {
    cwd: context.cwd,
    planPath: context.planPath,
    stateRoot: context.stateRoot,
    runId: context.runId,
    provider: context.settings.reviewerProvider,
    model: context.settings.reviewerModel,
    budget: context.settings.budget,
    prompt: "Review the supplied candidate.",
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
    developerProvider: settings.developerProvider ?? "cursor",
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
    branch: settings.branch ?? "rewrite/clean-restart",
    cursorEnvironmentName: settings.cursorEnvironmentName ?? "Orcell",
    codexEnvironmentId: settings.codexEnvironmentId ?? "",
    repositoryUrl: settings.repositoryUrl,
    candidateBranch: settings.candidateBranch,
    human: settings.human ?? "discord",
    notifyDiscord: settings.notifyDiscord === true,
    commands: settings.commands,
    fixture: settings.fixture === true,
    pollMs: settings.pollMs ?? 1_000,
    clock: settings.clock,
    apiKey: settings.apiKey,
    baseUrl: settings.baseUrl,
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
  return currentIndex > targetIndex;
}

function phaseReached(state, phaseId, phases) {
  const currentIndex = phases.findIndex((phase) => phase.phaseId === state.currentPhase);
  const targetIndex = phases.findIndex((phase) => phase.phaseId === phaseId);
  return currentIndex >= targetIndex;
}

async function loadDotEnv(cwd) {
  try {
    const text = await readFile(join(cwd, ".env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#") || !trimmed.includes("=")) {
        continue;
      }
      const index = trimmed.indexOf("=");
      const key = trimmed.slice(0, index).trim();
      const value = trimmed.slice(index + 1).trim();
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    if (!(error && typeof error === "object" && error.code === "ENOENT")) {
      throw error;
    }
  }
}

async function changedFiles(cwd, signal) {
  const inspection = await inspectGit({ cwd }, signal);
  return [...new Set([...inspection.staged, ...inspection.unstaged, ...inspection.untracked])];
}

async function readCandidateBranch(context) {
  const record = await readCandidateRecord(context);
  return record?.branch ?? null;
}

async function readCandidateRecord(context) {
  try {
    const file = await resolveSafeRunFile(stateRef(context), "candidate-branch.json");
    const value = JSON.parse(await readFile(file.path, "utf8"));
    return {
      branch: typeof value.branch === "string" ? value.branch : null,
      sha: typeof value.sha === "string" ? value.sha : null,
    };
  } catch {
    return null;
  }
}

async function writeCandidateBranch(context, branch, sha = null) {
  const { writeFile } = await import("node:fs/promises");
  const file = await resolveSafeRunFile(stateRef(context), "candidate-branch.json");
  const previous = await readCandidateRecord(context);
  await writeFile(
    file.path,
    `${JSON.stringify({ branch, sha: sha ?? previous?.sha ?? null }, null, 2)}\n`,
  );
}

async function refreshInspection(context, signal) {
  const inspection = await inspectGit(
    { cwd: context.cwd, remote: context.settings.remote, remoteBranch: context.settings.branch },
    signal,
  );
  return { ...context, inspection };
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
