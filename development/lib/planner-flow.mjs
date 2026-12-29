import { mkdir, open, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSignal } from "orcell/runtime";
import cursorAdapter from "../steps/cursor.mjs";
import codexAdapter from "../steps/codex.mjs";
import askHuman from "../steps/ask-human.mjs";
import { inspectGit } from "./git-workspace.mjs";
import {
  completeInvocation,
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
import { currentClock } from "./recovery.mjs";

const PROVIDERS = new Set(["cursor", "codex"]);
const DEVELOPMENT_ROOT = dirname(fileURLToPath(new URL(".", import.meta.url)));

export async function runPlannerFlow(request, signal = getSignal()) {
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

  const lock = await holdLock(checked, plan.plan.planId, inspection, signal);
  if (!lock.ok) {
    return lock;
  }

  try {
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
    if (!recovered.ok) {
      return recovered;
    }
    loaded = await loadRun(request.state);
    if (!loaded.ok) {
      return loaded;
    }
  }

  const saved = await loadPlannerResult(request.state);
  if (
    saved.ok &&
    saved.result.status === "ready" &&
    saved.result.planHash === request.plan.hash &&
    saved.result.phase === phase.phaseId &&
    loaded.state.pendingDecision === null
  ) {
    return {
      ok: true,
      status: "ready",
      prompt: saved.result.prompt,
      reused: true,
      state: loaded.state,
    };
  }

  if (loaded.state.pendingDecision !== null) {
    const resumed = await resumePendingDecision(request, loaded.state, phase, signal);
    if (!resumed.ok || resumed.status !== "answered") {
      return resumed;
    }
    return invokePlanner(request, phase, signal, resumed.answer);
  }

  const answered = await latestAnsweredDecision(request.state, phase.phaseId);
  if (answered !== null && saved.ok && saved.result.status === "decision_request") {
    return invokePlanner(request, phase, signal, answered.answer);
  }

  return invokePlanner(request, phase, signal, null);
}

async function invokePlanner(request, phase, signal, answer) {
  throwIfAborted(signal);
  const loaded = await loadRun(request.state);
  if (!loaded.ok) {
    return loaded;
  }
  if (
    loaded.state.agent !== null &&
    loaded.state.agent !== request.provider
  ) {
    return {
      ok: false,
      reason: "provider_mismatch",
      state: loaded.state,
    };
  }

  const history = await loadDecisionHistory(request.state);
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

  const interpreted = interpretPlannerResult(adapterResult, preparedRole);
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
        : interpreted.failure?.detail ?? "invalid_structured_output",
      resumeAt: interpreted.ok ? null : interpreted.failure?.retryAt ?? null,
      auditRef: adapterResult.auditRef,
      auditDirectory,
      usage: adapterResult.usage,
    },
    signal,
  );
  if (!completed.ok) {
    return completed;
  }

  if (!adapterResult.ok) {
    return {
      ok: false,
      reason: adapterResult.failure?.kind ?? "unknown_failure",
      failure: adapterResult.failure,
      state: completed.state,
    };
  }
  if (!interpreted.ok) {
    return {
      ok: false,
      reason: interpreted.failure?.detail ?? "invalid_structured_output",
      state: completed.state,
    };
  }

  if (interpreted.output.status === "ready") {
    const saved = await savePlannerResult(request.state, {
      planHash: request.plan.hash,
      phase: phase.phaseId,
      status: "ready",
      prompt: interpreted.output.prompt,
      actionId,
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
    if (!updated.ok) {
      return updated;
    }
    return {
      ok: true,
      status: "ready",
      prompt: interpreted.output.prompt,
      reused: false,
      state: updated.state,
    };
  }

  return openDecision(request, phase, interpreted.output.decision, actionId, signal);
}

async function openDecision(request, phase, decision, actionId, signal) {
  const history = await loadDecisionHistory(request.state);
  const decisionId = `decision-${history.entries.length + 1}`;
  const requestFile = await resolveSafeRunFile(
    request.state,
    `${decisionId}-request.json`,
  );
  const record = {
    decisionId,
    phase: phase.phaseId,
    planHash: request.plan.hash,
    question: decision.question,
    options: decision.options,
    recommendation: decision.recommendation,
    evidence: decision.evidence,
    independentWork: decision.independentWork,
    actionId,
  };
  await writeExclusiveOrMatch(
    requestFile.path,
    `${JSON.stringify(record, null, 2)}\n`,
  );
  const saved = await savePlannerResult(request.state, {
    planHash: request.plan.hash,
    phase: phase.phaseId,
    status: "decision_request",
    prompt: null,
    decisionId,
    actionId,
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
        decisionId,
        logRef: requestFile.path,
      },
    },
  });
  if (!updated.ok) {
    return updated;
  }
  const resumed = await resumePendingDecision(
    request,
    updated.state,
    phase,
    signal,
  );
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
    await pauseRun(
      request.state,
      human.reason ?? human.status,
      null,
    );
    const paused = await loadRun(request.state);
    return {
      ok: false,
      status: human.status,
      reason: human.reason ?? "pending_decision",
      decision: loadedRequest.record,
      state: paused.ok ? paused.state : state,
    };
  }

  const history = await loadDecisionHistory(request.state);
  if (!history.entries.some((entry) => entry.decisionId === pending.decisionId)) {
    history.entries.push({
      decisionId: pending.decisionId,
      phase: phase.phaseId,
      planHash: request.plan.hash,
      question: loadedRequest.record.question,
      options: loadedRequest.record.options,
      recommendation: loadedRequest.record.recommendation,
      evidence: loadedRequest.record.evidence,
      independentWork: loadedRequest.record.independentWork,
      answer: human.answer,
      answeredAt: human.answeredAt,
    });
    const historyFile = await resolveSafeRunFile(request.state, "decisions.json");
    await writeReplace(historyFile.path, `${JSON.stringify(history, null, 2)}\n`);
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

async function confirmedSession(request, state) {
  if (state.sessionId === null || state.agent === null) {
    return { ok: true, sessionId: undefined };
  }
  const resume = verifyResumeIdentity({
    provider: request.provider,
    sessionProvider: state.agent,
    sessionId: state.sessionId,
    confirmedSessionId: state.sessionId,
    workspace: state.workspace,
    sessionWorkspace: state.workspace,
  });
  if (!resume.ok) {
    return { ...resume, state };
  }
  return { ok: true, sessionId: state.sessionId };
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
    .map(
      (entry) =>
        `- ${entry.decisionId}: ${entry.question} => ${entry.answer}`,
    )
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
  try {
    const file = await resolveSafeRunFile(state, "planner-result.json");
    const result = JSON.parse(await readFile(file.path, "utf8"));
    if (
      result === null ||
      typeof result !== "object" ||
      typeof result.planHash !== "string" ||
      typeof result.phase !== "string" ||
      (result.status !== "ready" && result.status !== "decision_request")
    ) {
      return { ok: false, reason: "invalid_planner_result" };
    }
    if (result.status === "ready" && typeof result.prompt !== "string") {
      return { ok: false, reason: "invalid_planner_result" };
    }
    return { ok: true, result };
  } catch {
    return { ok: false, reason: "missing" };
  }
}

async function savePlannerResult(state, result) {
  try {
    const file = await resolveSafeRunFile(state, "planner-result.json");
    await writeReplace(file.path, `${JSON.stringify(result, null, 2)}\n`);
    return { ok: true };
  } catch {
    return { ok: false, reason: "persist_failed" };
  }
}

async function loadDecisionHistory(state) {
  try {
    const file = await resolveSafeRunFile(state, "decisions.json");
    const history = JSON.parse(await readFile(file.path, "utf8"));
    if (!Array.isArray(history?.entries)) {
      return { entries: [] };
    }
    return { entries: history.entries };
  } catch {
    return { entries: [] };
  }
}

async function latestAnsweredDecision(state, phase) {
  const history = await loadDecisionHistory(state);
  for (let index = history.entries.length - 1; index >= 0; index -= 1) {
    const entry = history.entries[index];
    if (entry.phase === phase && typeof entry.answer === "string") {
      return entry;
    }
  }
  return null;
}

async function loadDecisionRequest(state, pending) {
  try {
    const file = await resolveSafeRunFile(state, `${pending.decisionId}-request.json`);
    const record = JSON.parse(await readFile(file.path, "utf8"));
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
  } catch {
    return { ok: false, reason: "missing_decision" };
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
    restart: request.restart === true,
    retry: request.retry === true,
    clock: request.clock,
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

async function writeReplace(path, contents) {
  const handle = await open(path, "w", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
  } finally {
    await handle.close();
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason;
  }
}
