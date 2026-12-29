import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { getSignal } from "orcell/runtime";
import cursorAdapter from "../steps/cursor.mjs";
import codexAdapter from "../steps/codex.mjs";
import { verifyAuditReference } from "./audit.mjs";
import { inspectGit } from "./git-workspace.mjs";
import { readReviewDiff } from "./git-review.mjs";
import { runAuthorizedGitWrite } from "./git-write.mjs";
import {
  applyRecoveryDecision,
  completeInvocation,
  emptyUsage,
  normalizeBudget,
  prepareInvocation,
  recheckRestart,
  verifyResumeIdentity,
} from "./invocation.mjs";
import { isSafeIdentifier, loadPlan } from "./plan.mjs";
import {
  implementerSchema,
  interpretImplementerResult,
  interpretReviewerResult,
  prepareImplementer,
  prepareReviewer,
  reviewerSchema,
} from "./roles.mjs";
import {
  initializeRun,
  loadRun,
  resolveSafeRunFile,
  saveIntent,
  saveOutcome,
  updateRun,
} from "./run-state.mjs";
import { acquireWorkspaceLock, readWorkspaceLock } from "./workspace-lock.mjs";
import { currentClock, waitForRecovery } from "./recovery.mjs";
import { runVerification } from "./verify.mjs";

const PROVIDERS = new Set(["cursor", "codex"]);
const ROLES = new Set(["planner", "implementer", "reviewer"]);
const GIT_KINDS = new Set(["git_stage", "git_commit", "git_push"]);
const SUMMARY_LINE_LIMIT = 40;
const SUMMARY_BYTE_LIMIT = 8_192;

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

export async function summarizeVerificationFailure(results) {
  if (!Array.isArray(results) || results.length === 0) {
    return {
      command: null,
      exitCode: null,
      status: "failed",
      excerpt: "verification produced no command results",
      stdoutRef: null,
      stderrRef: null,
    };
  }
  const failed = [...results].reverse().find((result) => result.status !== "passed")
    ?? results[results.length - 1];
  const stderr = await readLogExcerpt(failed.stderrRef);
  const stdout = await readLogExcerpt(failed.stdoutRef);
  const excerpt = [stderr, stdout]
    .filter((text) => text !== "")
    .join("\n")
    .trim();
  return {
    command: failed.command ?? null,
    exitCode: failed.exitCode ?? null,
    status: failed.status ?? "failed",
    excerpt: excerpt === "" ? "verification failed without captured output" : excerpt,
    stdoutRef: failed.stdoutRef ?? null,
    stderrRef: failed.stderrRef ?? null,
  };
}

export function buildFixPrompt(input) {
  const lines = [
    "Stay on the assigned phase and repair only the reported failure.",
    `Phase: ${input.phase}`,
    `Branch: ${input.branch}`,
    `Base SHA: ${input.baseSha ?? "unknown"}`,
    `Candidate SHA: ${input.candidateSha ?? "uncommitted"}`,
    "Do not commit, push, create a branch, or open a pull request.",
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
    if (typeof input.fixPrompt === "string" && input.fixPrompt.trim() !== "") {
      lines.push(input.fixPrompt);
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
    const funded = await ensureAuthorizedBudget(stateRef, loaded.state, checked.budget);
    if (!funded.ok) {
      return funded;
    }
    loaded = funded;
    if (loaded.state.status === "completed") {
      return { ok: false, reason: "completed_run", state: loaded.state };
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
          loaded.state,
          signal,
        );
      }
      return {
        ok: false,
        reason: "unfinished_intent",
        state: loaded.state,
        unfinishedIntent: true,
      };
    }
    if (loaded.state.baseSha === null) {
      const marked = await updateRun({
        ...stateRef,
        patch: { baseSha: inspection.headSha },
      });
      if (!marked.ok) {
        return marked;
      }
      loaded = marked;
    }
    if (needsRecovery(loaded.state, checked)) {
      const recovered = await recoverBeforeContinue(
        {
          ...checked,
          inspection,
          state: stateRef,
          lockOwnerToken: lock.ownerToken,
        },
        loaded.state,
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
      loaded = await loadRun(stateRef);
      if (!loaded.ok) {
        return loaded;
      }
    }
    return await execute(
      {
        ...checked,
        plan,
        inspection,
        state: stateRef,
        lockOwnerToken: lock.ownerToken,
      },
      loaded.state,
      signal,
    );
  } finally {
    if (lock.acquired) {
      await lock.release();
    }
  }
}

async function executeImplement(request, state, signal) {
  const reused = await reuseCompleted(request, state, "implement-result.json", signal);
  if (reused !== null) {
    return reused;
  }
  if (typeof request.prompt !== "string" || request.prompt.trim() === "") {
    return { ok: false, reason: "invalid_prompt", state };
  }
  return invokeImplementer(request, state, signal, {
    role: "implementer",
    stage: "implement",
    prompt: request.prompt,
    resultFile: "implement-result.json",
    actionPrefix: "implement",
  });
}

async function executeFix(request, state, signal) {
  const reused = await reuseCompleted(request, state, "fix-result.json", signal);
  if (reused !== null) {
    return reused;
  }
  const source = await resolveFixSource(request, state);
  if (!source.ok) {
    return source;
  }
  const prompt = buildFixPrompt({
    phase: state.currentPhase,
    branch: state.branch,
    baseSha: state.baseSha,
    candidateSha: state.candidateSha,
    source: source.source,
    summary: source.summary,
    findings: source.findings,
    fixPrompt: source.fixPrompt,
  });
  return invokeImplementer(request, state, signal, {
    role: "implementer",
    stage: "fix",
    prompt,
    resultFile: "fix-result.json",
    actionPrefix: "fix",
  });
}

async function executeVerify(request, state, signal) {
  const reused = await reuseCompleted(request, state, "verify-result.json", signal);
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
    : await summarizeVerificationFailure(verified.results);
  const evidence = {
    kind: "verification_outcome",
    actionId,
    ok: verified.ok === true,
    reason: verified.ok ? null : verified.reason,
    headSha: request.inspection.headSha,
    fingerprint: request.inspection.contentFingerprint,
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
      status: verified.ok ? "running" : "running",
      failureReason: verified.ok ? null : verified.reason ?? "check_failed",
    },
  });
  if (!outcome.ok) {
    return outcome;
  }
  if (verified.ok && verified.evidence !== null) {
    await updateRun({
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
  }
  const saved = await saveOperationResult(request.state, "verify-result.json", {
    actionId,
    ok: verified.ok === true,
    reason: verified.ok ? null : verified.reason,
    summary,
    evidence: verified.evidence ?? null,
    hash: written.hash,
    path: written.path,
    headSha: request.inspection.headSha,
    fingerprint: (await inspectGit({ cwd: request.cwd }, signal)).contentFingerprint,
  });
  if (!saved.ok) {
    return saved;
  }
  const latest = await loadRun(request.state);
  if (!verified.ok) {
    return {
      ok: false,
      reason: verified.reason ?? "check_failed",
      summary,
      results: verified.results,
      state: latest.ok ? latest.state : outcome.state,
    };
  }
  return {
    ok: true,
    reused: false,
    evidence: verified.evidence,
    results: verified.results,
    state: latest.ok ? latest.state : outcome.state,
  };
}

async function executeReview(request, state, signal) {
  const reused = await reuseCompleted(request, state, "review-result.json", signal);
  if (reused !== null) {
    return reused;
  }
  const candidateSha = request.candidateSha ?? state.candidateSha;
  const baseSha = request.baseSha ?? state.baseSha;
  if (typeof candidateSha !== "string" || typeof baseSha !== "string") {
    return { ok: false, reason: "candidate_required", state };
  }
  const blocked = await assertReviewIdentity(request, candidateSha, signal);
  if (!blocked.ok) {
    return { ...blocked, state };
  }

  const preparedRole = await prepareReviewer(
    {
      phase: state.currentPhase,
      prompt: request.prompt ?? "Review the supplied candidate.",
      cwd: request.cwd,
      baseSha,
      candidateSha,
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

  const invoked = await invokeRole(request, state, signal, {
    role: "reviewer",
    stage: "review",
    prompt: preparedRole.prompt,
    schema: reviewerSchema,
    interpret: (result) => interpretReviewerResult(result, preparedRole),
    actionPrefix: "review",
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
  if (after.headSha !== candidateSha || after.clean !== true) {
    return {
      ok: false,
      reason: after.headSha !== candidateSha ? "candidate_mismatch" : "workspace_changed",
      state: invoked.state,
    };
  }
  const diff = await readReviewDiff(
    { cwd: request.cwd, baseSha, candidateSha },
    signal,
  );
  if (!diff.ok) {
    return {
      ok: false,
      reason: diff.failure?.detail ?? "diff_unavailable",
      state: invoked.state,
    };
  }

  const verdict = invoked.output.verdict;
  const saved = await saveOperationResult(request.state, "review-result.json", {
    actionId: invoked.actionId,
    ok: true,
    verdict,
    findings: invoked.output.findings,
    fixPrompt: invoked.output.fixPrompt,
    reason: invoked.output.reason,
    baseSha,
    candidateSha,
    auditPath: invoked.auditRef.path,
    auditHash: invoked.auditRef.hash,
    headSha: after.headSha,
    fingerprint: after.contentFingerprint,
  });
  if (!saved.ok) {
    return saved;
  }
  const updated = await updateRun({
    ...request.state,
    patch: {
      currentStage: "reviewed",
      reviewVerdict: verdict,
      candidateSha,
      status: verdict === "BLOCKED" ? "blocked" : "running",
      failureReason: verdict === "BLOCKED" ? invoked.output.reason : null,
    },
  });
  return {
    ok: verdict === "PASS",
    verdict,
    findings: invoked.output.findings,
    fixPrompt: invoked.output.fixPrompt,
    reason: invoked.output.reason,
    reused: false,
    state: updated.ok ? updated.state : invoked.state,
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
  if (completedAction(state, actionId)) {
    return {
      ok: true,
      reused: true,
      candidateSha: state.candidateSha,
      state,
    };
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

async function invokeImplementer(request, state, signal, invocation) {
  const before = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  const preparedRole = prepareImplementer({
    phase: state.currentPhase,
    prompt: invocation.prompt,
    cwd: request.cwd,
  });
  const invoked = await invokeRole(request, state, signal, {
    role: "implementer",
    stage: invocation.stage,
    prompt: preparedRole.prompt,
    schema: implementerSchema,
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
  const saved = await saveOperationResult(request.state, invocation.resultFile, {
    actionId: invoked.actionId,
    ok: true,
    status: invoked.output.status,
    summary: invoked.output.summary,
    sessionId: invoked.sessionId,
    provider: request.provider,
    model: request.model ?? null,
    auditPath: invoked.auditRef.path,
    auditHash: invoked.auditRef.hash,
    headSha: after.headSha,
    fingerprint: after.contentFingerprint,
  });
  if (!saved.ok) {
    return saved;
  }
  const updated = await updateRun({
    ...request.state,
    patch: {
      currentStage: invocation.stage === "fix" ? "fixed" : "implemented",
      status: "running",
      failureReason: null,
    },
  });
  return {
    ok: true,
    reused: false,
    summary: invoked.output.summary,
    sessionId: invoked.sessionId,
    state: updated.ok ? updated.state : invoked.state,
  };
}

async function invokeRole(request, state, signal, invocation) {
  throwIfAborted(signal);
  const bound = await bindRoleSession(request, state, invocation.role);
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
    adapterResult = await callAdapter(request, {
      prompt: invocation.prompt,
      schema: invocation.schema,
      sessionId: bound.sessionId,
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
    ? invocation.interpret({
        ok: adapterResult.ok,
        output: verified.record.structuredOutput ?? adapterResult.output,
        text: adapterResult.text,
        sessionId: verified.record.sessionId ?? adapterResult.sessionId,
        failure: adapterResult.failure,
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
      sessionId: adapterResult.sessionId ?? bound.sessionId,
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

  if (!adapterResult.ok) {
    const recovered = await recoverFailedInvocation(
      request,
      completed.state,
      signal,
      adapterResult.failure,
    );
    if (recovered.ok && recovered.retry === true) {
      return invokeRole(request, recovered.state ?? completed.state, signal, invocation);
    }
    return recovered.ok === false
      ? recovered
      : {
          ok: false,
          reason:
            adapterResult.failure?.detail ??
            adapterResult.failure?.kind ??
            "unknown_failure",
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

  const sessionId = adapterResult.sessionId ?? bound.sessionId ?? null;
  const stored = await saveRoleSession(request.state, invocation.role, {
    provider: request.provider,
    model: request.model ?? bound.model ?? null,
    sessionId,
  });
  if (!stored.ok) {
    return stored;
  }
  return {
    ok: true,
    output: interpreted.output,
    sessionId,
    actionId,
    auditRef: adapterResult.auditRef,
    state: completed.state,
  };
}

async function bindRoleSession(request, state, role) {
  const sessions = await loadRoleSessions(request.state);
  if (!sessions.ok) {
    return sessions;
  }
  const recorded = sessions.roles[role] ?? null;
  if (recorded !== null) {
    if (recorded.provider !== request.provider) {
      return { ok: false, reason: "provider_mismatch", state };
    }
    if (
      recorded.model !== null &&
      request.model !== undefined &&
      recorded.model !== request.model
    ) {
      return { ok: false, reason: "model_mismatch", state };
    }
    if (
      request.sessionId !== undefined &&
      recorded.sessionId !== null &&
      request.sessionId !== recorded.sessionId
    ) {
      return { ok: false, reason: "session_mismatch", state };
    }
  }
  for (const other of ROLES) {
    if (other === role) {
      continue;
    }
    const foreign = sessions.roles[other];
    if (
      foreign?.sessionId &&
      request.sessionId !== undefined &&
      request.sessionId === foreign.sessionId
    ) {
      return { ok: false, reason: "session_mismatch", state };
    }
  }

  const sessionId =
    request.sessionId ?? recorded?.sessionId ?? undefined;
  if (sessionId !== undefined && sessionId !== null) {
    const resume = verifyResumeIdentity({
      provider: request.provider,
      sessionProvider: recorded?.provider ?? request.provider,
      sessionId,
      confirmedSessionId: sessionId,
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
    model: recorded?.model ?? request.model ?? null,
    state: updated.state,
  };
}

async function reuseCompleted(request, state, fileName, signal) {
  const saved = await loadOperationResult(request.state, fileName);
  if (!saved.ok && saved.reason !== "missing") {
    return saved;
  }
  if (!saved.ok) {
    return null;
  }
  if (saved.result.ok !== true && request.retry !== true) {
    const inspection = await inspectGit({ cwd: request.cwd }, signal);
    if (
      saved.result.headSha === inspection.headSha &&
      saved.result.fingerprint === inspection.contentFingerprint
    ) {
      return {
        ok: false,
        reason: saved.result.reason ?? "check_failed",
        summary: saved.result.summary ?? null,
        reused: true,
        state,
      };
    }
    return null;
  }
  if (saved.result.ok !== true) {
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
    saved.result.headSha !== inspection.headSha ||
    saved.result.fingerprint !== inspection.contentFingerprint
  ) {
    if (fileName === "verify-result.json" || fileName === "fix-result.json") {
      return null;
    }
    if (
      fileName === "review-result.json" &&
      typeof request.candidateSha === "string" &&
      request.candidateSha !== saved.result.candidateSha
    ) {
      return null;
    }
    return {
      ok: false,
      reason:
        saved.result.headSha !== inspection.headSha
          ? "candidate_mismatch"
          : "workspace_changed",
      state,
    };
  }
  if (fileName === "review-result.json") {
    if (
      typeof request.candidateSha === "string" &&
      saved.result.candidateSha !== request.candidateSha
    ) {
      return null;
    }
    return {
      ok: saved.result.verdict === "PASS",
      verdict: saved.result.verdict,
      findings: saved.result.findings,
      fixPrompt: saved.result.fixPrompt,
      reason: saved.result.reason,
      reused: true,
      state,
    };
  }
  return {
    ok: true,
    reused: true,
    summary: saved.result.summary ?? null,
    evidence: saved.result.evidence ?? null,
    sessionId: saved.result.sessionId ?? null,
    state,
  };
}

async function resolveFixSource(request, state) {
  if (request.source === "review" || (request.source === undefined && state.reviewVerdict === "CHANGES_REQUESTED")) {
    const review = await loadOperationResult(request.state, "review-result.json");
    if (!review.ok) {
      return { ok: false, reason: "missing_review", state };
    }
    if (review.result.verdict !== "CHANGES_REQUESTED") {
      return { ok: false, reason: "review_not_failed", state };
    }
    return {
      ok: true,
      source: "review",
      findings: review.result.findings ?? [],
      fixPrompt: review.result.fixPrompt ?? null,
    };
  }
  const verify = await loadOperationResult(request.state, "verify-result.json");
  if (!verify.ok) {
    return { ok: false, reason: "missing_verification", state };
  }
  if (verify.result.ok === true) {
    return { ok: false, reason: "verification_passed", state };
  }
  return {
    ok: true,
    source: "verification",
    summary: verify.result.summary ?? {
      command: null,
      exitCode: null,
      status: "failed",
      excerpt: "verification failed",
    },
  };
}

async function assertReviewIdentity(request, candidateSha, signal) {
  const inspection = await inspectGit(
    {
      cwd: request.cwd,
      remote: request.remote,
      remoteBranch: request.remoteBranch,
    },
    signal,
  );
  if (inspection.headSha !== candidateSha) {
    return { ok: false, reason: "candidate_mismatch", inspection };
  }
  if (inspection.clean !== true) {
    return { ok: false, reason: "workspace_changed", inspection };
  }
  return { ok: true, inspection };
}

async function recoverFailedInvocation(request, state, signal, failure) {
  if (request.retry !== true && request.recovery !== true) {
    return {
      ok: false,
      reason: failure?.detail ?? failure?.kind ?? "unknown_failure",
      failure,
      state,
    };
  }
  const budget = normalizeBudget(state.budget);
  const applied = await applyRecoveryDecision({
    cwd: request.cwd,
    remote: request.remote,
    remoteBranch: request.remoteBranch,
    lockOwnerToken: request.lockOwnerToken,
    state: request.state,
    signal,
    recovery: {
      failure: failure ?? { kind: "unknown_failure", retryAt: null },
      attempt: Math.max(0, state.attempts - 1),
      maxAttempts: budget.maxAttempts ?? 0,
      safeToRetry: true,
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
    reason: applied.reason ?? "blocked",
    action: applied.action,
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

function nextActionId(state, prefix) {
  const used = state.history.filter(
    (event) =>
      event.event === "intent" &&
      typeof event.actionId === "string" &&
      event.actionId.startsWith(`${prefix}-`),
  ).length;
  return `${prefix}-${used + 1}`;
}

function completedAction(state, actionId) {
  return state.history.some(
    (event) => event.event === "outcome" && event.actionId === actionId,
  );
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

async function persistOperationEvidence(request, actionId, evidence, suffix = "intent") {
  try {
    const file = await resolveSafeRunFile(
      request.state,
      `${suffix}-${actionId}.json`,
    );
    const body = `${JSON.stringify(evidence, null, 2)}\n`;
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

async function loadRoleSessions(state) {
  const file = await resolveSafeRunFile(state, "role-sessions.json");
  const loaded = await readJsonRecord(file.path);
  if (!loaded.ok && loaded.reason === "missing") {
    return { ok: true, roles: {} };
  }
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.value === null || typeof loaded.value !== "object") {
    return { ok: false, reason: "invalid_role_sessions" };
  }
  return { ok: true, roles: loaded.value.roles ?? {} };
}

async function saveRoleSession(state, role, record) {
  const loaded = await loadRoleSessions(state);
  if (!loaded.ok) {
    return loaded;
  }
  const next = {
    roles: {
      ...loaded.roles,
      [role]: record,
    },
  };
  try {
    const file = await resolveSafeRunFile(state, "role-sessions.json");
    await writeAtomic(file.path, `${JSON.stringify(next, null, 2)}\n`);
    return { ok: true };
  } catch {
    return { ok: false, reason: "persist_failed" };
  }
}

async function loadOperationResult(state, fileName) {
  const file = await resolveSafeRunFile(state, fileName);
  const loaded = await readJsonRecord(file.path);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.value === null || typeof loaded.value !== "object") {
    return { ok: false, reason: "invalid_operation_result" };
  }
  return { ok: true, result: loaded.value };
}

async function saveOperationResult(state, fileName, result) {
  try {
    const file = await resolveSafeRunFile(state, fileName);
    await writeAtomic(file.path, `${JSON.stringify(result, null, 2)}\n`);
    return { ok: true };
  } catch {
    return { ok: false, reason: "persist_failed" };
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

async function readLogExcerpt(path) {
  if (typeof path !== "string") {
    return "";
  }
  try {
    const text = await readFile(path, "utf8");
    const clipped =
      text.length > SUMMARY_BYTE_LIMIT ? text.slice(-SUMMARY_BYTE_LIMIT) : text;
    const lines = clipped.split(/\r?\n/);
    return lines.slice(-SUMMARY_LINE_LIMIT).join("\n").trim();
  } catch {
    return "";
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
