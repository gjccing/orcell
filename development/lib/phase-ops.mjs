import { phaseMetrics, qualityScore } from "./phase-quality.mjs";
import { writeDevelopmentLog } from "./run-log.mjs";
import { reportConversation } from "./workflow-diagnostics.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, storedContents, unlink } from "./run-files.mjs";
import { dirname, isAbsolute, join } from "node:path";
import { getSignal } from "orcell/runtime";
import cursorAdapter from "../steps/cursor.mjs";
import codexAdapter from "../steps/codex.mjs";
import cursorCloudAdapter from "../steps/cursor-cloud.mjs";
import codexCloudAdapter from "../steps/codex-cloud.mjs";
import { verifyAuditReference } from "./audit.mjs";
import { authorizeGitWrite, inspectGit, readGitEvidence } from "./git-workspace.mjs";
import { readReviewDiff } from "./git-review.mjs";
import { runAuthorizedGitWrite, verifyPersistedCandidate } from "./git-write.mjs";
import {
  applyRecoveryDecision,
  completeInvocation,
  emptyUsage,
  normalizeBudget,
  prepareInvocation,
  recheckRestart,
  verifyResumeIdentity,
} from "./invocation.mjs";
import { isSafeIdentifier, loadPlan, formatPhaseContext, formatDecisionHistory } from "./plan.mjs";
import { loadDecisionHistory, recordOwnerDecision } from "./planner-flow.mjs";
import { summarizeVerificationFailure } from "./verification-failure.mjs";
import {
  implementerSchema,
  interpretImplementerResult,
  interpretReviewerResult,
  prepareCloudImplementer,
  prepareImplementer,
  prepareReviewer,
  preparePlanner,
  interpretPlannerResult,
} from "./roles.mjs";
import {
  loadRun,
  resolveSafeRunFile,
  saveIntent,
  saveOutcome,
  updateRun,
} from "./run-state.mjs";
import { acquireWorkspaceLock, readWorkspaceLock } from "./workspace-lock.mjs";
import { controllerRepairReason } from "./cloud-codex.mjs";
import { resolveCursorCloudEnvironment } from "./cloud-cursor.mjs";
import { reclassifyStoredFailure } from "./provider-failure.mjs";
import { currentClock, waitForRecovery } from "./recovery.mjs";
import { runVerification } from "./verify.mjs";
import { runProcess } from "./process.mjs";

export { summarizeVerificationFailure } from "./verification-failure.mjs";

const PROVIDERS = new Set(["cursor", "codex"]);
const GIT_KINDS = new Set(["git_stage", "git_commit", "git_push"]);

export async function runImplement(request, signal) {
  return runHeldOperation(request, resolveSignal(signal), "implement", executeImplement);
}

export async function runVerify(request, signal) {
  return runHeldOperation(request, resolveSignal(signal), "verify", executeVerify);
}

export async function runReview(request, signal) {
  return runHeldOperation(request, resolveSignal(signal), "review", executeReview);
}

export async function runFix(request, signal) {
  return runHeldOperation(request, resolveSignal(signal), "fix", executeFix);
}

export async function runGitOperation(request, signal) {
  return runHeldOperation(request, resolveSignal(signal), "git", executeGit);
}

export function buildFixPrompt(input) {
  const lines = [
    "Stay on the assigned phase and repair only the reported failure.",
    `Phase: ${input.phase}`,
    `Branch: ${input.branch}`,
    `Base SHA: ${input.baseSha ?? "unknown"}`,
    `Candidate SHA: ${input.candidateSha ?? "uncommitted"}`,
    input.cloud === true
      ? "Update and push only the current cloud candidate branch. Do not push the formal branch or open a pull request."
      : "Do not commit, push, create a branch, or open a pull request.",
    "Do not call a reviewer.",
    "Do not switch provider or model.",
    "Resume the original implementer session.",
  ];
  if (input.source === "verification") {
    lines.push(
      "----- BEGIN VERIFICATION FAILURE -----",
      `Command: ${input.summary.command ?? "unknown"}`,
      `Exit code: ${input.summary.exitCode ?? "unknown"}`,
      `Status: ${input.summary.status ?? "failed"}`,
      `Failure reason: ${input.summary.reason ?? "check_failed"}`,
      input.summary.excerpt ?? "",
      "----- END VERIFICATION FAILURE -----",
    );
  } else {
    lines.push("----- BEGIN REVIEW FINDINGS -----");
    for (const finding of input.findings ?? []) {
      lines.push(
        `Location: ${finding.location}`,
        `Evidence: ${finding.evidence}`,
        `Impact: ${finding.impact}`,
        `Regression: ${finding.regressionTest}`,
      );
    }
    lines.push("----- END REVIEW FINDINGS -----");
  }
  return lines.join("\n");
}

async function runHeldOperation(request, signal, operation, execute) {
  throwIfAborted(signal);
  const checked = readRequest(request, operation);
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
    const loaded = await loadRun(stateRef);
    if (!loaded.ok) {
      return loaded;
    }
    const admitted = await admitOperation(
      {
        ...checked,
        plan,
        inspection,
        state: stateRef,
        lockOwnerToken: lock.ownerToken,
      },
      loaded.state,
    );
    if (!admitted.ok) {
      return admitted;
    }
    let current = admitted;
    const funded = await ensureAuthorizedBudget(stateRef, current.state, checked.budget);
    if (!funded.ok) {
      return funded;
    }
    current = funded;
    if (current.state.status === "completed") {
      return { ok: false, reason: "completed_run", state: current.state };
    }
    if (current.state.pendingDecision !== null) {
      return {
        ok: false,
        reason: "pending_decision",
        state: current.state,
      };
    }
    if (loaded.unfinishedIntent) {
      if (operation === "git") {
        return await execute(
          {
            ...checked,
            plan,
            inspection,
            state: stateRef,
            lockOwnerToken: lock.ownerToken,
          },
          current.state,
          signal,
        );
      }
      return {
        ok: false,
        reason: "unfinished_intent",
        state: current.state,
        unfinishedIntent: true,
      };
    }
    if (current.state.baseSha === null) {
      const marked = await updateRun({
        ...stateRef,
        patch: { baseSha: inspection.headSha },
      });
      if (!marked.ok) {
        return marked;
      }
      current = marked;
    }
    if (needsRecovery(current.state, checked)) {
      const recovered = await recoverBeforeContinue(
        {
          ...checked,
          inspection,
          state: stateRef,
          lockOwnerToken: lock.ownerToken,
        },
        current.state,
        signal,
      );
      if (!recovered.ok && recovered.reason !== "budget_exhausted") {
        return {
          ...recovered,
          reason:
            recovered.reason === "blocked"
              ? recovered.detail ?? "blocked"
              : recovered.reason,
        };
      }
      const reloaded = await loadRun(stateRef);
      if (!reloaded.ok) {
        return reloaded;
      }
      current = reloaded;
    }
    return await execute(
      {
        ...checked,
        plan,
        inspection,
        state: stateRef,
        lockOwnerToken: lock.ownerToken,
      },
      current.state,
      signal,
    );
  } finally {
    if (lock.acquired) {
      await lock.release();
    }
  }
}

async function admitOperation(request, state) {
  if (state.runId !== request.runId || state.planId !== request.plan.plan.planId) {
    return { ok: false, reason: "identity_mismatch", state };
  }
  if (state.planHash !== request.plan.hash) {
    return { ok: false, reason: "plan_changed", state };
  }
  if (
    state.workspace !== request.inspection.canonicalRoot ||
    state.branch !== request.inspection.branch
  ) {
    return { ok: false, reason: "identity_mismatch", state };
  }
  const lock = await readWorkspaceLock({ cwd: request.cwd });
  if (
    !lock.ok ||
    lock.lock.ownerToken !== request.lockOwnerToken ||
    lock.lock.planId !== state.planId ||
    lock.lock.runId !== state.runId ||
    lock.lock.workspace !== request.inspection.canonicalRoot
  ) {
    return { ok: false, reason: "lock_required", state };
  }
  return { ok: true, state };
}

async function executeImplement(request, state, signal) {
  const reused = await restoreAgentOperation(request, state, signal, {
    actionPrefix: "implement",
    kind: "implement",
    reuseOnChange: "block",
    phase: state.currentPhase,
  });
  if (reused !== null) {
    return reused;
  }
  if (typeof request.prompt !== "string" || request.prompt.trim() === "") {
    return { ok: false, reason: "invalid_prompt", state };
  }
  return invokeImplementer(request, state, signal, {
    stage: "implement",
    prompt: request.prompt,
    actionPrefix: "implement",
    kind: "implement",
  });
}

// Consult the existing read-only planner. Never grant a verdict or reset the
// repair counter. A completed consultation is bound to its triggering action.
async function consultPlanner(request, state, signal, stage, sourceId, question) {
  const original = lastCompletedForPrefix(state, "planner");
  if (original?.phase !== state.currentPhase) return { ok: false, reason: "planner_unconfirmed", state };
  const planner = await verifyCompletedAudit(request, original);
  if (!planner.ok || !planner.record.sessionId) return { ok: false, reason: "planner_unconfirmed", state };
  const prefix = `consult-${sourceId}`;
  const prior = lastCompletedForPrefix(state, prefix);
  let output;
  if (prior?.phase === state.currentPhase) {
    const audit = await verifyCompletedAudit(request, prior);
    if (!audit.ok || audit.record.sessionId !== planner.record.sessionId) {
      return { ok: false, reason: "consultation_unconfirmed", state };
    }
    output = audit.record.structuredOutput;
  } else {
    const context = await confirmedRoleContext(request, state);
    if (!context.ok) return context;
    const prepared = preparePlanner({
      phase: state.currentPhase, cwd: request.cwd,
      prompt: [context.prompt, "Phase clarification only. Resolve this issue from the existing contract and decisions. Do not change scope or approve code. Return a decision_request if owner input is needed.",
        `Source: ${sourceId}`, question].join("\n"),
    });
    const consulted = await invokeRole({
      ...request, provider: planner.record.provider, model: planner.record.model ?? undefined,
      sessionId: planner.record.sessionId, cloud: false, executable: undefined,
    }, state, signal, {
      role: "planner", stage, actionPrefix: prefix,
      prompt: prepared.prompt, schema: prepared.schema,
      interpret: result => interpretPlannerResult(result, prepared),
    });
    if (!consulted.ok) return consulted;
    output = consulted.output;
    state = consulted.state;
  }
  if (output.status === "ready") return { ok: true, state, advice: output.prompt };
  const decision = { ...output.decision, phase: state.currentPhase, decisionId: prefix };
  const history = await loadDecisionHistory(request.state);
  if (!history.ok) return { ...history, state };
  const saved = history.entries.find(entry => entry.decisionId === prefix);
  if (saved && (saved.phase !== state.currentPhase || saved.planHash !== request.plan.hash ||
      saved.question !== decision.question)) return { ok: false, reason: "decision_mismatch", state };
  const answer = saved ? { status: "answered", answer: saved.answer } : await request.askOwner(decision, signal);
  if (answer.status !== "answered" || !decision.options.includes(answer.answer)) {
    return { ok: false, reason: "pending_decision", state };
  }
  if (!saved) {
    const recorded = await recordOwnerDecision(request, state.currentPhase, prefix, decision, answer);
    if (!recorded.ok) return { ...recorded, state };
  }
  return { ok: true, state, advice: `Owner decision: ${decision.question} — ${answer.answer}` };
}

async function reviewQuality(request, state, output) {
  const events = state.history.filter(event => event.phase === state.currentPhase &&
    event.kind === "agent_invocation" && event.event === "outcome");
  const records = [];
  for (const event of events) {
    const audit = await verifyCompletedAudit(request, event);
    if (!audit.ok) return { ok: false, reason: "audit_unverified", state };
    records.push(audit.record);
  }
  const acceptance = request.plan.plan.phases.find(p => p.phaseId === state.currentPhase).acceptance;
  const quality = {
    score: qualityScore(output, acceptance), scores: output.scores, assessment: output.assessment,
    ...phaseMetrics(records),
  };
  writeDevelopmentLog({ type: "development.quality", phase: state.currentPhase,
    runId: state.runId, candidateSha: output.candidateSha, verdict: output.verdict, ...quality });
  return { ok: true, quality };
}

async function executeFix(request, state, signal) {
  const source = await resolveFixSource(request, state);
  if (!source.ok) {
    return source;
  }
  const reused = await restoreFixOperation(request, state, signal, source);
  if (reused !== null) {
    return reused;
  }
  let prompt = buildFixPrompt({
    cloud: request.cloud === true,
    phase: state.currentPhase,
    branch: state.branch,
    baseSha: state.baseSha,
    candidateSha: state.candidateSha,
    source: source.source,
    summary: source.summary,
    findings: source.findings,
  });
  const priorFix = lastCompletedForPrefix(state, "fix");
  if (request.quality && priorFix?.phase === state.currentPhase) {
    const prior = await loadCheckpointedEvidence(request, state, priorFix);
    if (!prior.ok) return prior;
    const kind = source.source === "review" ? "review-" : "verify-";
    if (prior.record.sourceActionId?.startsWith(kind)) {
      const advice = await consultPlanner(request, state, signal, "fix", source.actionId,
        "A repair did not resolve the failure. Suggest a bounded correction. Evidence: " +
        JSON.stringify(source.summary ?? source.findings));
      if (!advice.ok) return advice;
      state = advice.state;
      prompt += "\nPlanner clarification: " + advice.advice;
    }
  }
  return invokeImplementer(request, state, signal, {
    stage: "fix",
    prompt,
    actionPrefix: "fix",
    kind: "fix",
    sourceActionId: source.actionId,
    sourceEvidenceHash: source.evidenceHash,
  });
}

async function executeVerify(request, state, signal) {
  const reused = await restoreVerifyOperation(request, state, signal);
  if (reused !== null) {
    return reused;
  }
  if (!Array.isArray(request.commands) || request.commands.length === 0) {
    return { ok: false, reason: "invalid_commands", state };
  }

  const staged = await updateRun({
    ...request.state,
    patch: { currentStage: "verify", status: "running" },
  });
  if (!staged.ok) {
    return staged;
  }
  const actionId = nextActionId(staged.state, "verify");
  const intentEvidence = await persistOperationEvidence(request, actionId, {
    kind: "verification_intent",
    operation: "verify",
    headSha: request.inspection.headSha,
    fingerprint: request.inspection.contentFingerprint,
    commands: normalizeCommands(request.commands),
    isolated: request.isolated === true,
  });
  if (!intentEvidence.ok) {
    return intentEvidence;
  }
  const intent = await saveIntent({
    ...request.state,
    intent: {
      actionId,
      kind: "verification",
      logRef: intentEvidence.path,
    },
  });
  if (!intent.ok) {
    return intent;
  }

  const logDirectory = join(
    (await resolveSafeRunFile(request.state, "state.json")).directory,
    "verify",
  );
  let verified;
  try {
    verified = await runVerification(
      {
        cwd: request.cwd,
        logDirectory,
        commands: request.commands,
        isolated: request.isolated === true,
      },
      signal,
    );
  } catch (error) {
    if (signal.aborted) {
      await pauseRun(request.state, "cancelled", null);
      throw error;
    }
    throw error;
  }

  const summary = verified.ok
    ? null
    : await summarizeVerificationFailure(verified.results, verified.reason);
  const evidence = {
    kind: "verification_outcome",
    actionId,
    phase: staged.state.currentPhase,
    operation: "verify",
    ok: verified.ok === true,
    reason: verified.ok ? null : verified.reason,
    headSha: request.inspection.headSha,
    fingerprint: request.inspection.contentFingerprint,
    commands: normalizeCommands(request.commands),
    isolated: request.isolated === true,
    results: verified.results ?? [],
    summary,
    evidence: verified.evidence ?? null,
  };
  const written = await persistOperationEvidence(request, actionId, evidence, "outcome");
  if (!written.ok) {
    return {
      ok: false,
      reason: "persist_failed",
      state: (await loadRun(request.state)).state,
      unfinishedIntent: true,
    };
  }
  const outcome = await saveOutcome({
    ...request.state,
    outcome: {
      actionId,
      kind: "verification",
      result: verified.ok ? "completed" : "failed",
      logRef: written.path,
      hash: written.hash,
      status: "running",
      failureReason: verified.ok ? null : verified.reason ?? "check_failed",
    },
  });
  if (!outcome.ok) {
    return outcome;
  }
  if (verified.ok && verified.evidence !== null) {
    const marked = await updateRun({
      ...request.state,
      patch: {
        currentStage: "verified",
        testEvidence: {
          logRef: written.path,
          hash: written.hash,
          passed: verified.results.length,
          failed: 0,
        },
      },
    });
    if (!marked.ok) {
      return marked;
    }
  }
  if (!verified.ok) {
    const cleared = await updateRun({
      ...request.state,
      patch: { testEvidence: null },
    });
    if (!cleared.ok) {
      return cleared;
    }
    return {
      ok: false,
      reason: verified.reason ?? "check_failed",
      summary,
      results: verified.results,
      state: cleared.state,
    };
  }
  const latest = await loadRun(request.state);
  return {
    ok: true,
    reused: false,
    evidence: verified.evidence,
    results: verified.results,
    state: latest.ok ? latest.state : outcome.state,
  };
}

async function executeReview(request, state, signal) {
  const confirmed = confirmReviewTargets(request, state);
  if (!confirmed.ok) {
    return confirmed;
  }
  const evidence = await requireSuccessfulVerification(request, state, confirmed, signal);
  if (!evidence.ok) {
    return evidence;
  }
  const priorReview = lastCompletedForPrefix(state, "review");
  let pendingQuestion;
  if (request.quality && state.currentStage === "review" && priorReview?.phase === state.currentPhase) {
    const prior = await verifyCompletedAudit(request, priorReview);
    if (!prior.ok) return { ...prior, state };
    const output = prior.record.structuredOutput;
    if (output.candidateSha === confirmed.candidateSha) pendingQuestion = output.clarification;
  }
  if (!pendingQuestion) {
    const reused = await restoreReviewOperation(request, state, signal, confirmed);
    if (reused !== null) return reused;
  }
  const before = await assertReviewIdentity(request, confirmed, signal);
  if (!before.ok) {
    return { ...before, state };
  }

  const roleContext = await confirmedRoleContext(request, state);
  if (!roleContext.ok) return roleContext;
  const previousReview = priorReview;
  let previousCandidateSha;
  if (previousReview?.phase === state.currentPhase) {
    const audit = await verifyCompletedAudit(request, previousReview);
    if (!audit.ok) return { ...audit, state };
    previousCandidateSha = audit.record.structuredOutput.candidateSha;
    if (previousCandidateSha === confirmed.candidateSha) previousCandidateSha = undefined;
  }
  const preparedRole = await prepareReviewer(
    {
      previousCandidateSha,
      acceptance: request.quality ? request.plan.plan.phases.find(p => p.phaseId === state.currentPhase).acceptance : undefined,
      phase: state.currentPhase,
      prompt: [roleContext.prompt, `Controller verification: ${state.testEvidence.passed} commands passed for this exact candidate; inspect test adequacy, not execution.`, request.prompt ?? "Review the supplied candidate."].join("\n"),
      cwd: request.cwd,
      baseSha: confirmed.baseSha,
      candidateSha: confirmed.candidateSha,
    },
    signal,
  );
  if (!preparedRole.ok) {
    return {
      ok: false,
      reason: preparedRole.failure?.detail ?? "worktree_mismatch",
      state,
    };
  }

  const review = (current, advice) => invokeRole(request, current, signal, {
    role: "reviewer", stage: "review", actionPrefix: "review",
    prompt: advice ? preparedRole.prompt + "\nPlanner clarification: " + advice +
      "\nReturn a final verdict. If still uncertain, return BLOCKED with clarification null." : preparedRole.prompt,
    schema: preparedRole.schema,
    interpret: result => interpretReviewerResult(result, preparedRole),
  });
  let invoked = pendingQuestion
    ? { ok: true, state, actionId: priorReview.actionId, output: { clarification: pendingQuestion } }
    : await review(state);
  if (!invoked.ok) return invoked;
  if (request.quality && invoked.output.clarification) {
    const advice = await consultPlanner(request, invoked.state, signal, "review",
      invoked.actionId, invoked.output.clarification);
    if (!advice.ok) return advice;
    const unchanged = await assertReviewIdentity(request, confirmed, signal);
    if (!unchanged.ok) return unchanged;
    invoked = await review(advice.state, advice.advice);
    if (!invoked.ok) return invoked;
  }

  const after = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  if (
    after.canonicalRoot !== request.inspection.canonicalRoot ||
    after.branch !== request.inspection.branch
  ) {
    return { ok: false, reason: "identity_mismatch", state: invoked.state };
  }
  if (after.headSha !== confirmed.candidateSha || after.clean !== true) {
    return {
      ok: false,
      reason: after.headSha !== confirmed.candidateSha ? "candidate_mismatch" : "workspace_changed",
      state: invoked.state,
    };
  }
  const diff = await readReviewDiff(
    { cwd: request.cwd, baseSha: confirmed.baseSha, candidateSha: confirmed.candidateSha },
    signal,
  );
  if (!diff.ok) {
    return {
      ok: false,
      reason: diff.failure?.detail ?? "diff_unavailable",
      state: invoked.state,
    };
  }

  const report = request.quality ? await reviewQuality(request, invoked.state, invoked.output) : { ok: true };
  if (!report.ok) return report;
  const verdict = invoked.output.verdict;
  const updated = await updateRun({
    ...request.state,
    patch: {
      currentStage: "reviewed",
      reviewVerdict: verdict,
      candidateSha: confirmed.candidateSha,
      status: verdict === "BLOCKED" ? "blocked" : "running",
      failureReason: verdict === "BLOCKED" ? invoked.output.reason : null,
    },
  });
  if (!updated.ok) {
    return updated;
  }
  return {
    ok: verdict === "PASS",
    quality: report.quality,
    verdict,
    findings: invoked.output.findings,
    fixPrompt: invoked.output.fixPrompt,
    reason: invoked.output.reason,
    reused: false,
    state: updated.state,
  };
}

async function executeGit(request, state, signal) {
  if (!GIT_KINDS.has(request.kind)) {
    return { ok: false, reason: "unknown_pending_action", state };
  }
  if (state.pendingAction?.status === "intent") {
    const reconciled = await runAuthorizedGitWrite(
      {
        ...gitWriteRequest(request, state),
        actionId: state.pendingAction.actionId,
        kind: state.pendingAction.kind,
      },
      signal,
    );
    return reconciled;
  }
  const actionId = request.actionId ?? nextActionId(state, request.kind);
  const existing = outcomeForAction(state, actionId);
  if (existing !== null) {
    return reuseGitOperation(request, state, existing, signal);
  }
  const written = await runAuthorizedGitWrite(
    {
      ...gitWriteRequest(request, state),
      actionId,
      kind: request.kind,
    },
    signal,
  );
  return written;
}

async function reuseGitOperation(request, state, existing, signal) {
  if (existing.kind !== request.kind) {
    return { ok: false, reason: "action_mismatch", state };
  }
  const historical = await historicalGitOutcome(existing);
  if (existing.outcome?.result !== "completed") {
    return {
      ok: false,
      reason: existing.outcome?.result ?? "failed",
      reused: true,
      candidateSha: historical.candidateSha,
      state,
    };
  }
  const authorized = await authorizeGitWrite(
    {
      ...gitWriteRequest(request, state),
      actionId: existing.actionId,
      kind: request.kind,
      planId: state.planId,
      runId: state.runId,
    },
    gitOperationName(request.kind),
    signal,
  );
  if (!authorized.ok) {
    return { ...authorized, state };
  }
  return {
    ok: true,
    reused: true,
    candidateSha: historical.candidateSha,
    state,
  };
}

async function historicalGitOutcome(existing) {
  if (typeof existing.logRef !== "string") {
    return { candidateSha: null };
  }
  const sealed = await readGitEvidence(existing.logRef);
  if (sealed.ok && typeof sealed.evidence.candidateSha === "string") {
    return { candidateSha: sealed.evidence.candidateSha };
  }
  return { candidateSha: null };
}

async function invokeImplementer(request, state, signal, invocation) {
  const before = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  const roleContext = await confirmedRoleContext(request, state);
  if (!roleContext.ok) return roleContext;
  const preparedRole = (request.cloud === true ? prepareCloudImplementer : prepareImplementer)({
    phase: state.currentPhase,
    prompt: [roleContext.prompt, invocation.prompt].join("\n"),
    cwd: request.cwd,
    branch: state.branch,
    baseSha: state.baseSha,
  });
  const invoked = await invokeRole(request, state, signal, {
    role: "implementer",
    stage: invocation.stage,
    prompt: preparedRole.prompt,
    schema: preparedRole.schema,
    interpret: (result) => interpretImplementerResult(result, preparedRole),
    actionPrefix: invocation.actionPrefix,
  });
  if (!invoked.ok) {
    return invoked;
  }
  const after = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  if (after.headSha !== before.headSha) {
    return {
      ok: false,
      reason: "implementer_committed",
      state: invoked.state,
    };
  }
  if (invoked.output.status !== "completed") {
    return {
      ok: false,
      reason: invoked.output.reason ?? "blocked",
      state: invoked.state,
    };
  }
  let candidateBranch = null;
  let candidateSha = null;
  if (request.cloud === true) {
    if (after.remoteQuery === "failed" || after.remoteSha !== before.remoteSha ||
        after.branch !== before.branch || after.canonicalRoot !== before.canonicalRoot) {
      return { ok: false, reason: "git_identity_conflict", state: invoked.state };
    }
    candidateBranch = invoked.output?.candidateBranch;
    const reportedSha = typeof invoked.output?.candidateSha === "string"
      ? invoked.output.candidateSha.toLowerCase()
      : null;
    if (typeof candidateBranch !== "string" || candidateBranch.trim() === "" || ["main", "master", state.branch].includes(candidateBranch)) {
      return { ok: false, reason: "candidate_branch_unconfirmed", state: invoked.state };
    }
    const ref = `refs/heads/${candidateBranch}`;
    const valid = await runProcess({ executable: "git", args: ["check-ref-format", ref],
      cwd: request.cwd, prompt: null, signal });
    if (!valid.ok || valid.exitCode !== 0) return { ok: false, reason: "candidate_branch_unconfirmed", state: invoked.state };
    const resolved = await runProcess({ executable: "git", args: ["ls-remote", "--exit-code", request.remote ?? "origin", ref],
      cwd: request.cwd, prompt: null, signal });
    const match = resolved.stdout?.trim().split("\t");
    if (!resolved.ok || resolved.exitCode !== 0 || match?.length !== 2 ||
        !/^[0-9a-f]{40}$/.test(match[0]) || match[1] !== ref ||
        reportedSha === null || !/^[0-9a-f]{40}$/.test(reportedSha) || match[0] !== reportedSha) {
      return { ok: false, reason: "candidate_sha_unconfirmed", state: invoked.state };
    }
    candidateSha = match[0];
  }
  const written = await persistNamedEvidence(
    request.state,
    `${invocation.kind}-${invoked.actionId}.json`,
    {
      kind: `${invocation.kind}_outcome`,
      actionId: invoked.actionId,
      phase: state.currentPhase,
      operation: invocation.kind,
      auditPath: invoked.auditRef.path,
      auditHash: invoked.auditRef.hash,
      headSha: after.headSha,
      fingerprint: after.contentFingerprint,
      candidateBranch,
      candidateSha,
      sourceActionId: invocation.sourceActionId ?? null,
      sourceEvidenceHash: invocation.sourceEvidenceHash ?? null,
    },
  );
  if (!written.ok) {
    return written;
  }
  const checkpointed = await persistOperationCheckpoint(
    request,
    invoked.actionId,
    written,
  );
  if (!checkpointed.ok) {
    return checkpointed;
  }
  const updated = await updateRun({
    ...request.state,
    patch: {
      currentStage: invocation.stage === "fix" ? "fixed" : "implemented",
      status: "running",
      failureReason: null,
    },
  });
  if (!updated.ok) {
    return updated;
  }
  return {
    ok: true,
    reused: false,
    summary: invoked.output.summary,
    sessionId: invoked.sessionId,
    candidateBranch,
    candidateSha,
    state: updated.state,
  };
}

async function invokeRole(request, state, signal, invocation, networkRetries = 0) {
  throwIfAborted(signal);
  const policy = await assertRecoveryPolicy(request, state, signal, networkRetries);
  if (!policy.ok) {
    return policy;
  }
  const bound = await bindRoleSession(request, policy.state, invocation.role);
  if (!bound.ok) {
    return bound;
  }
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  if (!consistentBudget(loaded.state.budget)) {
    return { ok: false, reason: "invalid_budget", state: loaded.state };
  }

  const staged = await updateRun({
    ...request.state,
    patch: { currentStage: invocation.stage, status: "running" },
  });
  if (!staged.ok) {
    return staged;
  }
  const actionId = nextActionId(staged.state, invocation.actionPrefix);
  const model = bound.model ?? request.model;
  const prepared = await prepareInvocation(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
      lockOwnerToken: request.lockOwnerToken,
      state: request.state,
      provider: request.provider,
      prompt: invocation.prompt,
      schema: invocation.schema,
      actionId,
      retry: request.retry === true,
    },
    signal,
  );
  if (!prepared.ok) {
    return prepared;
  }

  const auditDirectory = await runAuditDirectory(request.state);
  let adapterResult;
  try {
    adapterResult = await callAdapter(
      { ...request, model },
      {
        prompt: invocation.prompt,
        schema: invocation.schema,
        sessionId: bound.sessionId,
        auditDirectory,
        actionId,
      },
    );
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
    ? invocation.interpret({
        ok: adapterResult.ok,
        output: verified.record.structuredOutput ?? adapterResult.output,
        text: adapterResult.text,
        sessionId: verified.record.sessionId ?? adapterResult.sessionId,
        failure: verified.record.failure ?? adapterResult.failure,
      })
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
      sessionId: verified.ok
        ? verified.record.sessionId ?? adapterResult.sessionId ?? bound.sessionId
        : adapterResult.sessionId ?? bound.sessionId,
      result: interpreted.ok ? "completed" : "failed",
      status: interpreted.ok ? "running" : "blocked",
      failureReason: interpreted.ok
        ? null
        : verified.record?.failure?.kind ??
          interpreted.failure?.detail ??
          adapterResult.failure?.kind ??
          "invalid_structured_output",
      resumeAt: verified.ok ? verified.record.failure?.retryAt ?? null : null,
      auditRef: adapterResult.auditRef,
      auditDirectory,
      usage: verified.ok ? verified.record.usage : emptyUsage(),
    },
    signal,
  );
  if (!completed.ok) {
    return completed;
  }
  if (verified.ok) reportConversation(invocation.stage, request.provider, request.cloud === true, verified.record.sessionId);

  if (!adapterResult.ok || !interpreted.ok) {
    const failure = await failureFromAudit(request, completed.state);
    if (!adapterResult.ok) {
      // A dropped stream alone does not establish that the remote turn ended.
      if (failure.kind === "network_error" && request.provider === "codex") {
        if (!verified.ok || !terminalFailure(verified.record) ||
            (bound.sessionId && verified.record.sessionId !== bound.sessionId)) {
          return { ok: false, reason: "uncertain_result", state: completed.state };
        }
        return invokeRole(request, completed.state, signal, invocation, networkRetries + 1);
      }
      const recovered = await recoverFailedInvocation(
        request,
        completed.state,
        signal,
        failure,
      );
      if (recovered.ok && recovered.retry === true) {
        return invokeRole(request, recovered.state ?? completed.state, signal, invocation);
      }
      return recovered.ok === false
        ? recovered
        : {
            ok: false,
            reason: failure.detail ?? failure.kind ?? "unknown_failure",
            failure,
            state: recovered.state ?? completed.state,
          };
    }
    return {
      ok: false,
      reason: interpreted.failure?.detail ?? "invalid_structured_output",
      state: completed.state,
    };
  }

  return {
    ok: true,
    output: interpreted.output,
    sessionId: verified.record.sessionId ?? null,
    model: verified.record.model ?? model ?? null,
    candidateBranch: adapterResult.candidateBranch ?? null,
    actionId,
    auditRef: adapterResult.auditRef,
    state: completed.state,
  };
}

function terminalFailure(record) {
  if (record.truncated) return false;
  try {
    return JSON.parse(record.stdout.trim().split(/\r?\n/).at(-1)).type === "turn.failed";
  } catch {
    return false;
  }
}

async function assertRecoveryPolicy(request, state, signal, networkRetries) {
  const clock = request.clock ?? currentClock();
  if (state.resumeAt !== null && Date.parse(state.resumeAt) > clock.now()) {
    return {
      ok: false,
      reason: "resume_wait",
      resumeAt: state.resumeAt,
      state,
    };
  }
  const budget = normalizeBudget(state.budget);
  if (budget.limit !== null && (budget.remaining ?? 0) <= 0) {
    return { ok: false, reason: "budget_exhausted", state };
  }
  if (budget.maxAttempts !== null && state.attempts >= budget.maxAttempts) {
    return { ok: false, reason: "retry_limit", state };
  }
  if (!lastAgentInvocationFailed(state)) {
    return { ok: true, state };
  }
  if (state.agent !== null && state.agent !== request.provider) {
    return { ok: true, state };
  }
  const failure = await failureFromAudit(request, state);
  if (
    typeof failure.retryAt === "string" &&
    Date.parse(failure.retryAt) > clock.now()
  ) {
    return {
      ok: false,
      reason: "resume_wait",
      resumeAt: failure.retryAt,
      state,
    };
  }
  if (networkRetries > 0 && failure.kind === "network_error") {
    return recoverFailedInvocation(request, state, signal, failure, networkRetries);
  }
  if (request.retry !== true && request.recovery !== true) {
    if (await canRetryUnconfirmedEnvironment(request, state, failure, signal)) {
      return { ok: true, state };
    }
    return {
      ok: false,
      reason: failure.detail ?? failure.kind ?? "unknown_failure",
      failure,
      state,
    };
  }
  const recovered = await recoverFailedInvocation(request, state, signal, failure);
  if (recovered.ok && recovered.retry === true) {
    return { ok: true, state: recovered.state ?? state };
  }
  return recovered.ok === false
    ? recovered
    : { ok: false, reason: failure.kind ?? "unknown_failure", failure, state };
}

async function bindRoleSession(request, state, role) {
  const confirmed = await confirmedRoleSession(request, state, role);
  if (!confirmed.ok) {
    return confirmed;
  }
  if (confirmed.session !== null) {
    if (confirmed.session.provider !== request.provider) {
      return { ok: false, reason: "provider_mismatch", state };
    }
    if (
      confirmed.session.model !== null &&
      request.model !== undefined &&
      confirmed.session.model !== request.model
    ) {
      return { ok: false, reason: "model_mismatch", state };
    }
    if (
      request.sessionId !== undefined &&
      confirmed.session.sessionId !== null &&
      request.sessionId !== confirmed.session.sessionId
    ) {
      return { ok: false, reason: "session_mismatch", state };
    }
  } else if (request.sessionId !== undefined) {
    const foreign = await foreignRoleSession(request, state, role, request.sessionId);
    if (foreign) {
      return { ok: false, reason: "session_mismatch", state };
    }
    return { ok: false, reason: "session_unconfirmed", state };
  }

  const sessionId = confirmed.session?.sessionId ?? undefined;
  const model = confirmed.session?.model ?? request.model ?? null;
  if (sessionId !== undefined && sessionId !== null) {
    const resume = verifyResumeIdentity({
      provider: request.provider,
      sessionProvider: confirmed.session.provider,
      sessionId,
      confirmedSessionId: confirmed.session.sessionId,
      workspace: state.workspace,
      sessionWorkspace: state.workspace,
    });
    if (!resume.ok) {
      return { ...resume, state };
    }
  }

  const updated = await updateRun({
    ...request.state,
    patch: {
      agent: request.provider,
      sessionId: sessionId ?? null,
    },
  });
  if (!updated.ok) {
    return updated;
  }
  return {
    ok: true,
    sessionId: sessionId ?? undefined,
    model,
    state: updated.state,
  };
}

async function confirmedRoleSession(request, state, role) {
  for (let index = state.history.length - 1; index >= 0; index -= 1) {
    const event = state.history[index];
    if (
      event.event !== "outcome" ||
      event.kind !== "agent_invocation" ||
      event.outcome?.result !== "completed" ||
      event.phase !== state.currentPhase
    ) {
      continue;
    }
    const audit = await verifyCompletedAudit(request, event);
    if (!audit.ok) {
      continue;
    }
    if (audit.record.structuredOutput?.role !== role) {
      continue;
    }
    return {
      ok: true,
      session: {
        role,
        provider: audit.record.provider,
        model: audit.record.model ?? null,
        sessionId: audit.record.sessionId ?? null,
        actionId: event.actionId,
        auditHash: event.outcome.hash,
        outcome: "completed",
      },
    };
  }
  return { ok: true, session: null };
}

async function foreignRoleSession(request, state, role, sessionId) {
  for (const event of state.history) {
    if (
      event.event !== "outcome" ||
      event.kind !== "agent_invocation" ||
      event.outcome?.result !== "completed"
    ) {
      continue;
    }
    const audit = await verifyCompletedAudit(request, event);
    if (
      audit.ok &&
      audit.record.sessionId === sessionId &&
      audit.record.structuredOutput?.role !== role
    ) {
      return true;
    }
  }
  return false;
}

async function restoreAgentOperation(request, state, signal, spec) {
  const completed = lastOutcomeForPrefix(state, spec.actionPrefix, "completed");
  if (completed === null) {
    return null;
  }
  const evidence = await loadCheckpointedEvidence(request, state, completed);
  if (evidence.ok && spec.phase !== undefined && evidence.record.phase !== spec.phase) {
    return null;
  }
  const restored = await restoreAgentResult(request, state, completed, spec);
  if (!restored.ok) {
    return restored;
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
    restored.result.headSha !== inspection.headSha ||
    restored.result.fingerprint !== inspection.contentFingerprint
  ) {
    if (spec.reuseOnChange === "rerun") {
      return null;
    }
    return {
      ok: false,
      reason:
        restored.result.headSha !== inspection.headSha
          ? "candidate_mismatch"
          : "workspace_changed",
      state,
    };
  }
  return {
    ok: true,
    reused: true,
    summary: restored.result.summary ?? null,
    sessionId: restored.result.sessionId ?? null,
    candidateBranch: restored.result.candidateBranch ?? null,
    candidateSha: restored.result.candidateSha ?? null,
    state,
  };
}

async function restoreFixOperation(request, state, signal, source) {
  const completed = lastOutcomeForPrefix(state, "fix", "completed");
  if (completed === null || completed.phase !== state.currentPhase) {
    return null;
  }
  const bound = await loadCheckpointedEvidence(request, state, completed);
  if (!bound.ok) {
    return bound;
  }
  if (
    bound.record.sourceActionId !== source.actionId ||
    bound.record.sourceEvidenceHash !== source.evidenceHash
  ) {
    return null;
  }
  return restoreAgentOperation(request, state, signal, {
    actionPrefix: "fix",
    kind: "fix",
    reuseOnChange: "rerun",
    phase: state.currentPhase,
  });
}

async function restoreReviewOperation(request, state, signal, confirmed) {
  const completed = lastOutcomeForPrefix(state, "review", "completed");
  if (completed === null || completed.phase !== state.currentPhase) {
    return null;
  }
  const restored = await restoreReviewResult(request, state, completed, confirmed);
  if (!restored.ok) {
    return restored;
  }
  if (restored.result.candidateSha !== confirmed.candidateSha) {
    return null;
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
    inspection.canonicalRoot !== state.workspace ||
    inspection.branch !== state.branch ||
    inspection.headSha !== confirmed.candidateSha
  ) {
    return {
      ok: false,
      reason:
        inspection.headSha !== confirmed.candidateSha
          ? "candidate_mismatch"
          : "identity_mismatch",
      state,
    };
  }
  if (inspection.clean !== true) {
    return { ok: false, reason: "workspace_changed", state };
  }
  if (
    state.currentStage !== "reviewed" ||
    state.reviewVerdict !== restored.result.verdict ||
    state.candidateSha !== confirmed.candidateSha
  ) {
    return {
      ok: false,
      reason: "blocked",
      detail: "checkpoint_incomplete",
      state,
    };
  }
  return {
    ok: restored.result.verdict === "PASS",
    verdict: restored.result.verdict,
    findings: restored.result.findings,
    fixPrompt: restored.result.fixPrompt,
    reason: restored.result.reason,
    reused: true,
    state,
  };
}

async function restoreVerifyOperation(request, state, signal) {
  const latest = lastOutcomeForPrefix(state, "verify");
  if (latest === null) {
    return null;
  }
  const evidence = await loadEvidenceByRef(latest.logRef, latest.outcome?.hash);
  if (!evidence.ok) {
    return { ok: false, reason: "blocked", detail: evidence.reason, state };
  }
  if (!commandsEqual(evidence.record.commands, request.commands) ||
      (evidence.record.isolated === true) !== (request.isolated === true)) {
    return null;
  }
  if (evidence.record.phase !== undefined && evidence.record.phase !== state.currentPhase) {
    return null;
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
    evidence.record.headSha !== inspection.headSha ||
    evidence.record.fingerprint !== inspection.contentFingerprint
  ) {
    return null;
  }
  if (latest.outcome?.result !== "completed" || evidence.record.ok !== true) {
    if (request.retry === true) {
      return null;
    }
    return {
      ok: false,
      reason: evidence.record.reason ?? "check_failed",
      summary: evidence.record.summary ?? null,
      reused: true,
      state,
    };
  }
  return {
    ok: true,
    reused: true,
    evidence: evidence.record.evidence ?? null,
    state,
  };
}

async function restoreAgentResult(request, state, completed, spec) {
  const audit = await verifyCompletedAudit(request, completed);
  if (!audit.ok) {
    return { ok: false, reason: "blocked", detail: audit.reason ?? "audit_unverified", state };
  }
  const evidence = await loadCheckpointedEvidence(request, state, completed);
  if (!evidence.ok) {
    return evidence;
  }
  if (
    evidence.record.auditPath !== completed.logRef ||
    evidence.record.auditHash !== completed.outcome.hash
  ) {
    return { ok: false, reason: "blocked", detail: "result_unbound", state };
  }
  const interpreted = interpretImplementerResult(
    {
      ok: true,
      output: audit.record.structuredOutput,
      sessionId: audit.record.sessionId,
    },
    { phase: state.currentPhase },
  );
  if (!interpreted.ok) {
    return { ok: false, reason: "blocked", detail: "result_mismatch", state };
  }
  return {
    ok: true,
    result: {
      summary: interpreted.output.summary ?? null,
      sessionId: audit.record.sessionId ?? null,
      headSha: evidence.record.headSha,
      fingerprint: evidence.record.fingerprint,
      candidateBranch: evidence.record.candidateBranch ?? null,
      candidateSha: evidence.record.candidateSha ?? null,
    },
  };
}

async function restoreReviewResult(request, state, completed, confirmed) {
  const audit = await verifyCompletedAudit(request, completed);
  if (!audit.ok) {
    return { ok: false, reason: "blocked", detail: audit.reason ?? "audit_unverified", state };
  }
  const interpreted = interpretReviewerResult(
    {
      ok: true,
      output: audit.record.structuredOutput,
      sessionId: audit.record.sessionId,
    },
    {
      phase: state.currentPhase,
      baseSha: confirmed.baseSha,
      candidateSha: confirmed.candidateSha,
    },
  );
  if (!interpreted.ok) {
    if (audit.record.structuredOutput?.candidateSha !== confirmed.candidateSha) {
      return {
        ok: true,
        result: { candidateSha: audit.record.structuredOutput?.candidateSha ?? null },
      };
    }
    return { ok: false, reason: "blocked", detail: "result_mismatch", state };
  }
  return {
    ok: true,
    result: {
      verdict: interpreted.output.verdict,
      findings: interpreted.output.findings,
      fixPrompt: interpreted.output.fixPrompt,
      reason: interpreted.output.reason,
      candidateSha: interpreted.output.candidateSha,
    },
  };
}

export async function readCloudCandidate(stateRef, state) {
  const fixed = lastCompletedForPrefix(state, "fix");
  const implemented = lastCompletedForPrefix(state, "implement");
  const completed = fixed?.phase === state.currentPhase ? fixed : implemented;
  if (!completed || completed.phase !== state.currentPhase) return { ok: false, reason: "candidate_unconfirmed" };
  const restored = await restoreAgentResult({ state: stateRef }, state, completed, {});
  if (!restored.ok) return restored;
  const { candidateBranch, candidateSha } = restored.result;
  if (typeof candidateBranch !== "string" || !/^[0-9a-f]{40}$/.test(candidateSha ?? "")) {
    return { ok: false, reason: "candidate_unconfirmed" };
  }
  return { ok: true, candidateBranch, candidateSha };
}

async function verifyCompletedAudit(request, completed) {
  if (typeof completed.logRef !== "string" || typeof completed.outcome?.hash !== "string") {
    return { ok: false, reason: "audit_required" };
  }
  return verifyAuditReference({
    path: completed.logRef,
    hash: completed.outcome.hash,
    invocationId: completed.actionId,
    directory: await runAuditDirectory(request.state),
  });
}

async function failureFromAudit(request, state) {
  const pending = state.pendingAction;
  if (
    pending === null ||
    pending.kind !== "agent_invocation" ||
    typeof pending.logRef !== "string" ||
    typeof pending.outcome?.hash !== "string"
  ) {
    return { kind: "unknown_failure", retryAt: null };
  }
  const verified = await verifyAuditReference({
    path: pending.logRef,
    hash: pending.outcome.hash,
    invocationId: pending.actionId,
    directory: await runAuditDirectory(request.state),
  });
  if (verified.ok && verified.record.failure !== null) {
    const reason = controllerRepairReason(verified.record);
    if (reason) return { ...verified.record.failure, detail: reason };
    return reclassifyStoredFailure(
      verified.record.failure,
      verified.record.response,
      verified.record.endedAt,
    );
  }
  if (verified.ok && verified.record.structuredOutput === null) {
    return reclassifyStoredFailure(null, verified.record.response, verified.record.endedAt);
  }
  return { kind: "unknown_failure", retryAt: null };
}

// Supply the exact phase and recorded owner answers independently of any LLM's
// paraphrase. No other manifest phase is needed in the agent context.
async function confirmedRoleContext(request, state) {
  const history = await loadDecisionHistory(request.state);
  if (!history.ok) return { ...history, state };
  const context = [formatPhaseContext(request.plan, state.currentPhase), formatDecisionHistory(history)];
  const planned = lastCompletedForPrefix(state, "planner");
  if (request.quality && planned?.phase === state.currentPhase) {
    const audit = await verifyCompletedAudit(request, planned);
    if (!audit.ok) return { ...audit, state };
    const checklist = audit.record.structuredOutput?.checklist;
    if (checklist) context.push("Planner evidence targets in acceptance order: " + JSON.stringify(checklist));
  }
  return { ok: true, prompt: context.join("\n") };
}

async function resolveFixSource(request, state) {
  const current = currentFixFailure(state);
  if (current === null) {
    return { ok: false, reason: "missing_failure", state };
  }
  if (request.source !== undefined && request.source !== current.source) {
    return { ok: false, reason: "failure_mismatch", state };
  }
  if (current.source === "review") {
    const restored = await restoreReviewResult(request, state, current.event, {
      baseSha: state.baseSha,
      candidateSha: state.candidateSha,
    });
    if (!restored.ok) {
      return restored;
    }
    if (restored.result.verdict !== "CHANGES_REQUESTED") {
      return { ok: false, reason: "review_not_failed", state };
    }
    return {
      ok: true,
      source: "review",
      actionId: current.event.actionId,
      evidenceHash: current.event.outcome?.hash ?? null,
      findings: restored.result.findings ?? [],
      fixPrompt: restored.result.fixPrompt ?? null,
    };
  }
  const evidence = await loadEvidenceByRef(current.event.logRef, current.event.outcome?.hash);
  if (!evidence.ok) {
    return { ok: false, reason: "blocked", detail: evidence.reason, state };
  }
  if (evidence.record.ok === true) {
    return { ok: false, reason: "verification_passed", state };
  }
  return {
    ok: true,
    source: "verification",
    actionId: current.event.actionId,
    evidenceHash: current.event.outcome?.hash ?? evidence.hash,
    summary: evidence.record.summary ?? {
      command: null,
      exitCode: null,
      status: "failed",
      excerpt: "verification failed",
    },
  };
}

function currentFixFailure(state) {
  let latestVerify = null;
  let latestReview = null;
  for (const event of state.history) {
    if (event.event !== "outcome" || typeof event.actionId !== "string") {
      continue;
    }
    if (event.actionId.startsWith("verify-")) {
      latestVerify = event;
    }
    if (event.actionId.startsWith("review-")) {
      latestReview = event;
    }
  }
  const verifyFailed = latestVerify !== null && latestVerify.outcome?.result !== "completed";
  const reviewFailed =
    latestReview !== null &&
    latestReview.outcome?.result === "completed" &&
    state.reviewVerdict === "CHANGES_REQUESTED";
  if (verifyFailed && reviewFailed) {
    return latestVerify.at >= latestReview.at
      ? { source: "verification", event: latestVerify }
      : { source: "review", event: latestReview };
  }
  if (verifyFailed) {
    return { source: "verification", event: latestVerify };
  }
  if (reviewFailed) {
    return { source: "review", event: latestReview };
  }
  return null;
}

function confirmReviewTargets(request, state) {
  if (typeof state.baseSha !== "string" || typeof state.candidateSha !== "string") {
    return { ok: false, reason: "candidate_required", state };
  }
  if (request.baseSha !== undefined && request.baseSha !== state.baseSha) {
    return { ok: false, reason: "base_mismatch", state };
  }
  if (request.candidateSha !== undefined && request.candidateSha !== state.candidateSha) {
    return { ok: false, reason: "candidate_mismatch", state };
  }
  return {
    ok: true,
    baseSha: state.baseSha,
    candidateSha: state.candidateSha,
    state,
  };
}

async function requireSuccessfulVerification(request, state, confirmed, signal) {
  const latestVerify = lastOutcomeForPrefix(state, "verify");
  if (latestVerify !== null && latestVerify.outcome?.result !== "completed") {
    return { ok: false, reason: "verification_required", state };
  }
  const checkpoint = state.testEvidence;
  if (
    checkpoint === null ||
    typeof checkpoint.logRef !== "string" ||
    typeof checkpoint.hash !== "string" ||
    checkpoint.failed !== 0
  ) {
    return { ok: false, reason: "verification_required", state };
  }
  const verified = await verifyPersistedCandidate(
    {
      state: request.state,
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  if (!verified.ok) {
    return {
      ok: false,
      reason:
        verified.reason === "candidate_mismatch"
          ? "candidate_mismatch"
          : "verification_required",
      state,
    };
  }
  if (
    verified.candidateSha !== confirmed.candidateSha ||
    verified.hash !== checkpoint.hash
  ) {
    return {
      ok: false,
      reason:
        verified.candidateSha !== confirmed.candidateSha
          ? "candidate_mismatch"
          : "verification_required",
      state,
    };
  }
  return { ok: true, hash: verified.hash, evidence: verified.evidence };
}

async function assertReviewIdentity(request, confirmed, signal) {
  const inspection = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  if (
    inspection.canonicalRoot !== request.inspection.canonicalRoot ||
    inspection.branch !== request.inspection.branch
  ) {
    return { ok: false, reason: "identity_mismatch", inspection };
  }
  if (inspection.headSha !== confirmed.candidateSha) {
    return { ok: false, reason: "candidate_mismatch", inspection };
  }
  if (inspection.clean !== true) {
    return { ok: false, reason: "workspace_changed", inspection };
  }
  return { ok: true, inspection };
}

async function recoverFailedInvocation(request, state, signal, failure, networkRetries = 0) {
  if (!networkRetries && request.retry !== true && request.recovery !== true) {
    return {
      ok: false,
      reason: failure?.detail ?? failure?.kind ?? "unknown_failure",
      failure,
      state,
    };
  }
  const budget = normalizeBudget(state.budget);
  const kind = failure?.kind ?? "unknown_failure";
  const applied = await applyRecoveryDecision({
    cwd: request.cwd,
    remote: request.remote,
    remoteBranch: request.remoteBranch,
    lockOwnerToken: request.lockOwnerToken,
    state: request.state,
    signal,
    recovery: {
      shortWaitMs: request.workflowQuota ? 0 : undefined,
      now: (request.clock ?? currentClock()).now(),
      failure: failure ?? { kind: "unknown_failure", retryAt: null },
      attempt: networkRetries ? networkRetries - 1 : Math.max(0, state.attempts - 1),
      maxAttempts: networkRetries ? Math.max(0, (request.maxAttempts ?? 3) - 1) : budget.maxAttempts ?? 0,
      safeToRetry: kind !== "unknown_failure",
      previousInvocationComplete: true,
      budgetExhausted: budget.limit !== null && (budget.remaining ?? 0) <= 0,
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
    reason: applied.reason ?? failure?.kind ?? "blocked",
    action: applied.action,
    failure,
    resumeAt: applied.resumeAt ?? failure?.retryAt ?? null,
    state: applied.state ?? state,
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
  if (state.attempts === 0) {
    return { ok: true, state };
  }
  if (
    lastAgentInvocationFailed(state) &&
    request.retry !== true &&
    request.recovery !== true &&
    request.restart !== true
  ) {
    return { ok: true, state };
  }
  return recheckRestart(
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
}

function needsRecovery(state, request) {
  return (
    request.recovery === true ||
    request.retry === true ||
    request.restart === true ||
    state.status === "paused" ||
    state.resumeAt !== null ||
    (state.status === "blocked" && lastAgentInvocationFailed(state))
  );
}

async function canRetryUnconfirmedEnvironment(request, state, failure, signal) {
  const actionId = state.pendingAction?.actionId;
  if (
    failure?.detail !== "environment_unconfirmed" ||
    request.cloud !== true ||
    request.provider !== "cursor" ||
    state.sessionId !== null ||
    typeof actionId !== "string" ||
    !(actionId.startsWith("implement-") || actionId.startsWith("fix-")) ||
    typeof request.environmentName !== "string" ||
    request.environmentName.trim() === ""
  ) {
    return false;
  }
  const inspection = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  if (inspection.clean !== true || inspection.branch !== state.branch) {
    return false;
  }
  const verified = await verifyAuditReference({
    path: state.pendingAction.logRef,
    hash: state.pendingAction.outcome?.hash,
    invocationId: actionId,
    directory: await runAuditDirectory(request.state),
  });
  if (!verified.ok || verified.record.sessionId !== null) {
    return false;
  }
  const resolved = await resolveCursorCloudEnvironment(
    {
      apiKey: request.apiKey,
      baseUrl: request.baseUrl,
      environmentName: request.environmentName,
    },
    signal,
  );
  return resolved.ok === true;
}

function lastAgentInvocationFailed(state) {
  const pending = state.pendingAction;
  return (
    pending !== null &&
    pending.kind === "agent_invocation" &&
    pending.status === "outcome" &&
    pending.outcome?.result !== "completed"
  );
}

function gitWriteRequest(request, state) {
  return {
    cwd: request.cwd,
    remote: request.remote,
    remoteBranch: request.remoteBranch,
    lockOwnerToken: request.lockOwnerToken,
    planId: state.planId,
    runId: state.runId,
    expectedHead: request.expectedHead ?? request.inspection.headSha,
    expectedRemoteSha: request.expectedRemoteSha,
    files: request.files,
    message: request.message,
    evidence: request.evidence,
    candidateSha: request.candidateSha ?? state.candidateSha,
    authorization: request.authorization,
    state: request.state,
  };
}

function gitOperationName(kind) {
  if (kind === "git_stage") {
    return "stage";
  }
  if (kind === "git_commit") {
    return "commit";
  }
  if (kind === "git_push") {
    return "push";
  }
  return "unknown";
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
  if (request.cloud === true) {
    input.environmentName = request.environmentName;
    input.environmentId = request.environmentId;
    input.repositoryUrl = request.repositoryUrl;
    input.startingRef = request.startingRef;
    input.baseUrl = request.baseUrl;
    input.apiKey = request.apiKey;
    input.pollMs = request.pollMs;
    input.fixture = request.fixture === true;
    input.executable = request.executable;
    if (request.provider === "cursor") {
      return cursorCloudAdapter(input);
    }
    return codexCloudAdapter(input);
  }
  if (request.provider === "cursor") {
    return cursorAdapter(input);
  }
  return codexAdapter(input);
}

function nextActionId(state, prefix) {
  const used = state.history.filter(
    (event) =>
      event.event === "intent" &&
      typeof event.actionId === "string" &&
      event.actionId.startsWith(`${prefix}-`),
  ).length;
  return `${prefix}-${used + 1}`;
}

function lastCompletedForPrefix(state, prefix) {
  for (let index = state.history.length - 1; index >= 0; index -= 1) {
    const event = state.history[index];
    if (
      event.event === "outcome" &&
      typeof event.actionId === "string" &&
      event.actionId.startsWith(`${prefix}-`) &&
      event.outcome?.result === "completed"
    ) {
      return event;
    }
  }
  return null;
}

function lastOutcomeForPrefix(state, prefix, result) {
  for (let index = state.history.length - 1; index >= 0; index -= 1) {
    const event = state.history[index];
    if (
      event.event === "outcome" &&
      typeof event.actionId === "string" &&
      event.actionId.startsWith(`${prefix}-`)
    ) {
      if (result === undefined || event.outcome?.result === result) {
        return event;
      }
      if (result === "completed") {
        return null;
      }
    }
  }
  return null;
}

function outcomeForAction(state, actionId) {
  for (let index = state.history.length - 1; index >= 0; index -= 1) {
    const event = state.history[index];
    if (event.event === "outcome" && event.actionId === actionId) {
      return event;
    }
  }
  return null;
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

function authorizedBudget(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  if (!isPositiveInteger(value.limit)) {
    return null;
  }
  const remaining = value.remaining === undefined ? value.limit : value.remaining;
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

async function persistOperationCheckpoint(request, actionId, written) {
  const checkpointId = `opcheck-${actionId}`;
  if (!isSafeIdentifier(checkpointId)) {
    return { ok: false, reason: "invalid_action" };
  }
  const intent = await saveIntent({
    ...request.state,
    intent: {
      actionId: checkpointId,
      kind: "operation_checkpoint",
      logRef: written.path,
    },
  });
  if (!intent.ok) {
    return intent;
  }
  return saveOutcome({
    ...request.state,
    outcome: {
      actionId: checkpointId,
      kind: "operation_checkpoint",
      result: "completed",
      logRef: written.path,
      hash: written.hash,
      status: "running",
    },
  });
}

async function loadCheckpointedEvidence(request, state, completed) {
  const checkpoint = outcomeForAction(state, `opcheck-${completed.actionId}`);
  if (
    checkpoint === null ||
    checkpoint.kind !== "operation_checkpoint" ||
    checkpoint.outcome?.result !== "completed" ||
    typeof checkpoint.logRef !== "string" ||
    typeof checkpoint.outcome?.hash !== "string"
  ) {
    return { ok: false, reason: "blocked", detail: "checkpoint_incomplete", state };
  }
  const evidence = await loadEvidenceByRef(
    checkpoint.logRef,
    checkpoint.outcome.hash,
  );
  if (!evidence.ok) {
    return { ok: false, reason: "blocked", detail: evidence.reason, state };
  }
  if (evidence.record.actionId !== completed.actionId) {
    return { ok: false, reason: "blocked", detail: "result_unbound", state };
  }
  return evidence;
}

async function persistOperationEvidence(request, actionId, evidence, suffix = "intent") {
  return persistNamedEvidence(request.state, `${suffix}-${actionId}.json`, evidence);
}

async function persistNamedEvidence(state, fileName, evidence) {
  try {
    const file = await resolveSafeRunFile(state, fileName);
    const body = storedContents(file.path, `${JSON.stringify(evidence, null, 2)}\n`);
    await writeAtomic(file.path, body);
    return {
      ok: true,
      path: file.path,
      hash: createHash("sha256").update(body).digest("hex"),
    };
  } catch {
    return { ok: false, reason: "persist_failed" };
  }
}

async function loadNamedEvidence(state, fileName) {
  try {
    const file = await resolveSafeRunFile(state, fileName);
    return loadEvidenceByRef(file.path);
  } catch {
    return { ok: false, reason: "evidence_missing" };
  }
}

async function loadEvidenceByRef(path, expectedHash) {
  if (typeof path !== "string" || !isAbsolute(path)) {
    return { ok: false, reason: "evidence_missing" };
  }
  try {
    const text = await readFile(path, "utf8");
    const hash = createHash("sha256").update(text).digest("hex");
    if (typeof expectedHash === "string" && hash !== expectedHash) {
      return { ok: false, reason: "evidence_mismatch" };
    }
    const record = JSON.parse(text);
    if (record === null || typeof record !== "object") {
      return { ok: false, reason: "invalid_record" };
    }
    return { ok: true, record, hash, path };
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { ok: false, reason: "evidence_missing" };
    }
    return { ok: false, reason: "unreadable_record" };
  }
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

function readRequest(request, operation) {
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
  if (operation !== "verify" && operation !== "git") {
    if (!PROVIDERS.has(request.provider)) {
      return { ok: false, reason: "invalid_provider" };
    }
    if (
      request.model !== undefined &&
      (typeof request.model !== "string" || request.model.trim() === "")
    ) {
      return { ok: false, reason: "invalid_model" };
    }
  }
  return {
    ok: true,
    ...request,
    recovery: request.recovery === true,
    retry: request.retry === true,
    restart: request.restart === true,
  };
}

function normalizeCommands(commands) {
  if (!Array.isArray(commands)) {
    return [];
  }
  return commands.map((command) => ({
    executable: command?.executable ?? null,
    args: Array.isArray(command?.args) ? [...command.args] : [],
  }));
}

function commandsEqual(left, right) {
  return JSON.stringify(normalizeCommands(left)) === JSON.stringify(normalizeCommands(right));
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

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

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

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason;
  }
}
