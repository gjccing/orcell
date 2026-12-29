import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isSafeIdentifier } from "./plan.mjs";

const SCHEMA_VERSION = 2;
const UTC_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const PLAN_HASH_PATTERN = /^[0-9a-f]{64}$/;
const STATUSES = new Set([
  "initialized",
  "running",
  "paused",
  "blocked",
  "completed",
  "failed",
]);
const STATE_KEYS = [
  "schemaVersion",
  "planId",
  "planHash",
  "runId",
  "workspace",
  "branch",
  "currentPhase",
  "currentStage",
  "status",
  "baseSha",
  "candidateSha",
  "agent",
  "sessionId",
  "attempts",
  "budget",
  "pendingDecision",
  "pendingAction",
  "testEvidence",
  "reviewVerdict",
  "failureReason",
  "resumeAt",
  "updatedAt",
  "history",
];
const UPDATE_KEYS = [
  "workspace",
  "branch",
  "currentPhase",
  "currentStage",
  "status",
  "baseSha",
  "candidateSha",
  "agent",
  "sessionId",
  "attempts",
  "budget",
  "pendingDecision",
  "testEvidence",
  "reviewVerdict",
  "failureReason",
  "resumeAt",
];
const INTENT_METADATA_KEYS = [
  "status",
  "pendingDecision",
  "failureReason",
  "resumeAt",
];
const HISTORY_KEYS = [
  "at",
  "event",
  "actionId",
  "kind",
  "phase",
  "stage",
  "actionStatus",
  "outcome",
  "logRef",
  "status",
];
const FORBIDDEN_KEYS = [
  "apiKey",
  "authorization",
  "prompt",
  "rawResponse",
  "response",
  "secret",
  "token",
];

let persistForTests = null;

export function setRunStatePersistForTest(hooks) {
  persistForTests = hooks;
}

export function defaultDevelopmentStateRoot(workspaceRoot) {
  return join(requireAbsolute(workspaceRoot, "workspaceRoot"), ".workflow", "development");
}

export function runStateDirectory(stateRoot, planId, runId) {
  const root = requireAbsolute(stateRoot, "stateRoot");
  requireSafeId(planId, "planId");
  requireSafeId(runId, "runId");
  const directory = resolve(root, planId, runId);
  if (directory !== root && !directory.startsWith(`${root}${sep}`)) {
    throw new Error("Run state path escaped the state root");
  }
  return directory;
}

export async function resolveSafeRunFile(request, fileName) {
  if (
    typeof fileName !== "string" ||
    fileName.trim() === "" ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("..") ||
    fileName.includes("\0")
  ) {
    throw new Error("Run state path escaped the state root");
  }
  const location = await locate(request);
  const target = join(location.directory, fileName);
  await assertCanonicalEntry(location.directory, target);
  return {
    ...location,
    path: target,
  };
}

export async function loadRun(request) {
  const location = await locate(request);
  const loaded = await readState(location);
  if (!loaded.ok) {
    return loaded;
  }
  if (request.planHash !== undefined) {
    const planHash = normalizePlanHash(request.planHash);
    if (planHash === null) {
      return fail("invalid_plan_hash");
    }
    if (loaded.state.planHash !== planHash) {
      return {
        ok: false,
        reason: "plan_changed",
        state: loaded.state,
        unfinishedIntent: hasUnfinishedIntent(loaded.state),
      };
    }
  }
  return {
    ok: true,
    state: loaded.state,
    unfinishedIntent: hasUnfinishedIntent(loaded.state),
  };
}

export async function initializeRun(request) {
  const location = await locate(request);
  const planHash = normalizePlanHash(request.planHash);
  if (planHash === null) {
    return fail("invalid_plan_hash");
  }
  if (request.plan === null || typeof request.plan !== "object") {
    return fail("invalid_request");
  }
  if (request.plan.planId !== location.planId) {
    return fail("invalid_request");
  }
  if (!Array.isArray(request.plan.phases) || request.plan.phases.length === 0) {
    return fail("invalid_request");
  }

  const existing = await readState(location);
  if (existing.ok) {
    if (existing.state.status === "completed") {
      return { ok: false, reason: "completed_run", state: existing.state };
    }
    return { ok: false, reason: "already_initialized", state: existing.state };
  }
  if (existing.reason !== "missing") {
    return existing;
  }

  const timestamp = nowIso();
  const state = {
    schemaVersion: SCHEMA_VERSION,
    planId: location.planId,
    planHash,
    runId: location.runId,
    workspace: optionalText(request.workspace),
    branch: optionalText(request.branch),
    currentPhase: request.plan.phases[0].phaseId,
    currentStage: null,
    status: "initialized",
    baseSha: null,
    candidateSha: null,
    agent: null,
    sessionId: null,
    attempts: 0,
    budget: null,
    pendingDecision: null,
    pendingAction: null,
    testEvidence: null,
    reviewVerdict: null,
    failureReason: null,
    resumeAt: null,
    updatedAt: timestamp,
    history: [
      historyEvent({
        at: timestamp,
        event: "initialized",
        phase: request.plan.phases[0].phaseId,
        stage: null,
        status: "initialized",
      }),
    ],
  };

  const checked = validateState(state);
  if (!checked.ok) {
    return fail("invalid_state");
  }

  try {
    await writeCheckpoint(location.statePath, checked.state);
  } catch {
    return fail("persist_failed");
  }

  return { ok: true, state: checked.state, unfinishedIntent: false };
}

export async function updateRun(request) {
  const current = await loadMutable(request);
  if (!current.ok) {
    return current;
  }

  const patch = request.patch;
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    return fail("invalid_request");
  }
  if (containsForbidden(patch) || !hasOnlyAllowedKeys(patch, UPDATE_KEYS)) {
    return fail("invalid_patch");
  }
  if (hasUnfinishedIntent(current.state) && !isIntentMetadataPatch(patch)) {
    return {
      ok: false,
      reason: "unfinished_intent",
      state: current.state,
      unfinishedIntent: true,
    };
  }
  if (identityChanged(current.state.workspace, patch, "workspace")) {
    return fail("identity_locked");
  }
  if (identityChanged(current.state.branch, patch, "branch")) {
    return fail("identity_locked");
  }

  const timestamp = nowIso();
  const next = {
    ...current.state,
    ...normalizePatch(patch),
    updatedAt: timestamp,
    history: [
      ...current.state.history,
      historyEvent({
        at: timestamp,
        event: hasUnfinishedIntent(current.state) ? "metadata" : "updated",
        phase: patch.currentPhase ?? current.state.currentPhase,
        stage:
          patch.currentStage !== undefined
            ? patch.currentStage
            : current.state.currentStage,
        status: patch.status ?? current.state.status,
        logRef: logRefFrom({ ...current.state, ...normalizePatch(patch) }),
      }),
    ],
  };
  const checked = validateState(next);
  if (!checked.ok) {
    return fail("invalid_patch");
  }

  try {
    await writeCheckpoint(current.location.statePath, checked.state);
  } catch {
    return fail("persist_failed");
  }

  return {
    ok: true,
    state: checked.state,
    unfinishedIntent: hasUnfinishedIntent(checked.state),
  };
}

export async function saveIntent(request) {
  const current = await loadMutable(request);
  if (!current.ok) {
    return current;
  }
  if (hasUnfinishedIntent(current.state)) {
    return {
      ok: false,
      reason: "unfinished_intent",
      state: current.state,
      unfinishedIntent: true,
    };
  }

  const intent = request.intent;
  if (
    intent === null ||
    typeof intent !== "object" ||
    Array.isArray(intent) ||
    containsForbidden(intent) ||
    !isSafeIdentifier(intent.actionId) ||
    !isNonblank(intent.kind)
  ) {
    return fail("invalid_intent");
  }
  if (completedActionIds(current.state).has(intent.actionId)) {
    return {
      ok: false,
      reason: "duplicate_action",
      state: current.state,
      unfinishedIntent: false,
    };
  }

  const timestamp = nowIso();
  const pendingAction = {
    actionId: intent.actionId,
    kind: intent.kind,
    status: "intent",
    logRef: optionalText(intent.logRef),
    recordedAt: timestamp,
    outcome: null,
  };
  const next = {
    ...current.state,
    attempts:
      request.attempts !== undefined ? request.attempts : current.state.attempts,
    budget: request.budget !== undefined ? request.budget : current.state.budget,
    agent: request.agent !== undefined ? request.agent : current.state.agent,
    sessionId:
      request.sessionId !== undefined
        ? request.sessionId
        : current.state.sessionId,
    pendingAction,
    updatedAt: timestamp,
    history: [
      ...current.state.history,
      historyEvent({
        at: timestamp,
        event: "intent",
        actionId: pendingAction.actionId,
        kind: pendingAction.kind,
        phase: current.state.currentPhase,
        stage: current.state.currentStage,
        actionStatus: "intent",
        logRef: pendingAction.logRef,
        status: current.state.status,
      }),
    ],
  };
  const checked = validateState(next);
  if (!checked.ok) {
    return fail("invalid_intent");
  }

  try {
    await writeCheckpoint(current.location.statePath, checked.state);
  } catch {
    return fail("persist_failed");
  }

  return { ok: true, state: checked.state, unfinishedIntent: true };
}

export async function saveOutcome(request) {
  const current = await loadMutable(request);
  if (!current.ok) {
    return current;
  }
  if (!hasUnfinishedIntent(current.state)) {
    return {
      ok: false,
      reason: "no_unfinished_intent",
      state: current.state,
      unfinishedIntent: false,
    };
  }

  const outcome = request.outcome;
  if (
    outcome === null ||
    typeof outcome !== "object" ||
    Array.isArray(outcome) ||
    containsForbidden(outcome) ||
    outcome.actionId !== current.state.pendingAction.actionId ||
    (outcome.kind !== undefined &&
      outcome.kind !== current.state.pendingAction.kind) ||
    !isNonblank(outcome.result) ||
    (outcome.hash !== undefined &&
      outcome.hash !== null &&
      !PLAN_HASH_PATTERN.test(outcome.hash)) ||
    (outcome.candidateSha !== undefined &&
      outcome.candidateSha !== null &&
      !SHA_PATTERN.test(outcome.candidateSha))
  ) {
    return fail("invalid_outcome");
  }

  const timestamp = nowIso();
  const recordedOutcome = {
    result: outcome.result,
    recordedAt: timestamp,
    ...(typeof outcome.hash === "string" ? { hash: outcome.hash } : {}),
  };
  const pendingAction = {
    ...current.state.pendingAction,
    status: "outcome",
    logRef: optionalText(outcome.logRef) ?? current.state.pendingAction.logRef,
    outcome: recordedOutcome,
  };
  const next = {
    ...current.state,
    candidateSha:
      outcome.candidateSha !== undefined
        ? outcome.candidateSha
        : current.state.candidateSha,
    sessionId:
      outcome.sessionId !== undefined
        ? outcome.sessionId
        : current.state.sessionId,
    agent: outcome.agent !== undefined ? outcome.agent : current.state.agent,
    attempts:
      outcome.attempts !== undefined ? outcome.attempts : current.state.attempts,
    budget: outcome.budget !== undefined ? outcome.budget : current.state.budget,
    status: outcome.status !== undefined ? outcome.status : current.state.status,
    failureReason:
      outcome.failureReason !== undefined
        ? outcome.failureReason
        : current.state.failureReason,
    resumeAt:
      outcome.resumeAt !== undefined ? outcome.resumeAt : current.state.resumeAt,
    pendingAction,
    updatedAt: timestamp,
    history: [
      ...current.state.history,
      historyEvent({
        at: timestamp,
        event: "outcome",
        actionId: pendingAction.actionId,
        kind: pendingAction.kind,
        phase: current.state.currentPhase,
        stage: current.state.currentStage,
        actionStatus: "outcome",
        outcome: recordedOutcome,
        logRef: pendingAction.logRef,
        status: current.state.status,
      }),
    ],
  };
  const checked = validateState(next);
  if (!checked.ok) {
    return fail("invalid_outcome");
  }

  try {
    await writeCheckpoint(current.location.statePath, checked.state);
  } catch {
    return fail("persist_failed");
  }

  return { ok: true, state: checked.state, unfinishedIntent: false };
}

export async function loadHistory(request) {
  const loaded = await loadRun(request);
  if (!loaded.ok && loaded.reason !== "plan_changed") {
    if (loaded.reason === "missing") {
      return { ok: true, entries: [] };
    }
    return loaded;
  }
  return { ok: true, entries: loaded.state.history };
}

async function loadMutable(request) {
  const planHash = normalizePlanHash(request.planHash);
  if (planHash === null) {
    return fail("invalid_plan_hash");
  }
  const loaded = await loadRun({ ...request, planHash });
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.state.status === "completed") {
    return { ok: false, reason: "completed_run", state: loaded.state };
  }
  return { ...loaded, location: await locate(request) };
}

async function locate(request) {
  if (request === null || typeof request !== "object") {
    throw new Error("Run state request must be an object");
  }
  const stateRoot = resolveStateRoot(request);
  const directory = await resolveSafeRunDirectory(
    stateRoot,
    request.planId,
    request.runId,
  );
  const statePath = join(directory, "state.json");
  await assertCanonicalEntry(directory, statePath);
  return {
    planId: request.planId,
    runId: request.runId,
    stateRoot,
    directory,
    statePath,
  };
}

function resolveStateRoot(request) {
  if (request.stateRoot !== undefined) {
    return requireAbsolute(request.stateRoot, "stateRoot");
  }
  if (request.workspaceRoot !== undefined) {
    return defaultDevelopmentStateRoot(request.workspaceRoot);
  }
  throw new Error("Run state requires an absolute stateRoot");
}

async function resolveSafeRunDirectory(stateRoot, planId, runId) {
  const allowedRoot = (await canonicalRoot(stateRoot)) ?? resolve(stateRoot);
  const planDirectory = resolve(allowedRoot, planId);
  const directory = runStateDirectory(allowedRoot, planId, runId);
  await assertCanonicalEntry(allowedRoot, planDirectory);
  await assertCanonicalEntry(planDirectory, directory);
  return directory;
}

async function canonicalRoot(stateRoot) {
  const inspected = await inspectPath(stateRoot);
  if (!inspected.exists) {
    return null;
  }
  if (inspected.dangling) {
    throw new Error("Run state path escaped the state root");
  }
  return inspected.real;
}

async function assertCanonicalEntry(allowedParent, target) {
  const inspected = await inspectPath(target);
  if (!inspected.exists) {
    const resolved = resolve(target);
    if (
      resolved !== allowedParent &&
      !resolved.startsWith(`${allowedParent}${sep}`)
    ) {
      throw new Error("Run state path escaped the state root");
    }
    return;
  }
  if (inspected.dangling) {
    throw new Error("Run state path is a dangling symlink");
  }
  const expected = resolve(target);
  if (inspected.real !== expected) {
    throw new Error("Run state path escaped the state root");
  }
  if (
    inspected.real !== allowedParent &&
    !inspected.real.startsWith(`${allowedParent}${sep}`)
  ) {
    throw new Error("Run state path escaped the state root");
  }
}

async function inspectPath(target) {
  try {
    const stats = await lstat(target);
    if (stats.isSymbolicLink()) {
      try {
        return {
          exists: true,
          dangling: false,
          real: await realpath(target),
        };
      } catch (error) {
        if (isEnoent(error)) {
          return { exists: true, dangling: true, real: null };
        }
        throw error;
      }
    }
    return {
      exists: true,
      dangling: false,
      real: await realpath(target),
    };
  } catch (error) {
    if (isEnoent(error)) {
      return { exists: false, dangling: false, real: null };
    }
    throw error;
  }
}

async function readState(location) {
  const inspected = await inspectPath(location.statePath);
  if (!inspected.exists) {
    return fail("missing");
  }
  if (inspected.dangling || inspected.real !== resolve(location.statePath)) {
    throw new Error("Run state path escaped the state root");
  }

  let text;
  try {
    text = await readFile(location.statePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return fail("missing");
    }
    return fail("persist_failed");
  }

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return fail("invalid_state");
  }

  const checked = validateState(value);
  if (!checked.ok) {
    return fail(checked.reason);
  }
  if (
    checked.state.planId !== location.planId ||
    checked.state.runId !== location.runId
  ) {
    return fail("identity_mismatch");
  }
  return { ok: true, state: checked.state };
}

function validateState(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "invalid_state" };
  }
  if (containsForbidden(value) || !hasExactKeys(value, STATE_KEYS)) {
    return { ok: false, reason: "invalid_state" };
  }
  if (value.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, reason: "unsupported_version" };
  }
  if (
    !isSafeIdentifier(value.planId) ||
    !isSafeIdentifier(value.runId) ||
    !isPlanHash(value.planHash) ||
    !isOptionalText(value.workspace) ||
    !isOptionalText(value.branch) ||
    !isSafeIdentifier(value.currentPhase) ||
    !isOptionalText(value.currentStage) ||
    !STATUSES.has(value.status) ||
    !isOptionalSha(value.baseSha) ||
    !isOptionalSha(value.candidateSha) ||
    !isOptionalText(value.agent) ||
    !isOptionalText(value.sessionId) ||
    !isAttemptCount(value.attempts) ||
    !isOptionalBudget(value.budget) ||
    !isOptionalDecision(value.pendingDecision) ||
    !isOptionalAction(value.pendingAction) ||
    !isOptionalEvidence(value.testEvidence) ||
    !isOptionalVerdict(value.reviewVerdict) ||
    !isOptionalText(value.failureReason) ||
    !isOptionalInstant(value.resumeAt) ||
    !isUtcInstant(value.updatedAt) ||
    !isHistoryConsistent(value)
  ) {
    return { ok: false, reason: "invalid_state" };
  }
  return { ok: true, state: value };
}

function isHistoryConsistent(state) {
  const history = state.history;
  if (!Array.isArray(history) || history.length === 0 || !history.every(isHistoryEvent)) {
    return false;
  }
  if (
    history[0].event !== "initialized" ||
    history[0].actionId !== null ||
    history[0].kind !== null ||
    history[0].actionStatus !== null ||
    history[0].outcome !== null
  ) {
    return false;
  }

  const seenIntent = new Set();
  const seenOutcome = new Set();
  let openIntent = null;
  let lastAction = null;

  for (const event of history.slice(1)) {
    if (event.event === "initialized") {
      return false;
    }
    if (event.event === "intent") {
      if (
        event.actionStatus !== "intent" ||
        event.actionId === null ||
        !isNonblank(event.kind) ||
        event.outcome !== null ||
        openIntent !== null ||
        seenIntent.has(event.actionId)
      ) {
        return false;
      }
      seenIntent.add(event.actionId);
      openIntent = event;
      lastAction = event;
      continue;
    }
    if (event.event === "outcome") {
      if (
        event.actionStatus !== "outcome" ||
        openIntent === null ||
        event.actionId !== openIntent.actionId ||
        event.kind !== openIntent.kind ||
        seenOutcome.has(event.actionId)
      ) {
        return false;
      }
      seenOutcome.add(event.actionId);
      openIntent = null;
      lastAction = event;
      continue;
    }
    if (event.event === "updated" || event.event === "metadata") {
      if (
        event.actionId !== null ||
        event.kind !== null ||
        event.actionStatus !== null ||
        event.outcome !== null
      ) {
        return false;
      }
      continue;
    }
    return false;
  }

  if (openIntent !== null) {
    return (
      state.status !== "completed" &&
      pendingMatches(state.pendingAction, openIntent, "intent")
    );
  }
  if (lastAction !== null && lastAction.event === "outcome") {
    return pendingMatches(state.pendingAction, lastAction, "outcome");
  }
  return state.pendingAction === null;
}

function pendingMatches(pendingAction, event, status) {
  if (
    pendingAction === null ||
    pendingAction.status !== status ||
    pendingAction.actionId !== event.actionId ||
    pendingAction.kind !== event.kind ||
    pendingAction.logRef !== event.logRef
  ) {
    return false;
  }
  if (status === "intent") {
    return pendingAction.outcome === null && event.outcome === null;
  }
  return outcomesEqual(pendingAction.outcome, event.outcome);
}

function outcomesEqual(left, right) {
  return (
    left !== null &&
    right !== null &&
    left.result === right.result &&
    left.recordedAt === right.recordedAt &&
    left.hash === right.hash
  );
}

function isHistoryEvent(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !hasExactKeys(value, HISTORY_KEYS) ||
    !isUtcInstant(value.at) ||
    !isNonblank(value.event) ||
    !(value.actionId === null || isSafeIdentifier(value.actionId)) ||
    !isOptionalText(value.kind) ||
    !isSafeIdentifier(value.phase) ||
    !isOptionalText(value.stage) ||
    !(
      value.actionStatus === null ||
      value.actionStatus === "intent" ||
      value.actionStatus === "outcome"
    ) ||
    !isOptionalText(value.logRef) ||
    !STATUSES.has(value.status)
  ) {
    return false;
  }
  if (value.actionStatus === "outcome") {
    return isOutcomeMetadata(value.outcome);
  }
  return value.outcome === null;
}

function historyEvent(fields) {
  return {
    at: fields.at,
    event: fields.event,
    actionId: fields.actionId ?? null,
    kind: fields.kind ?? null,
    phase: fields.phase,
    stage: fields.stage ?? null,
    actionStatus: fields.actionStatus ?? null,
    outcome: fields.outcome ?? null,
    logRef: fields.logRef ?? null,
    status: fields.status,
  };
}

function normalizePatch(patch) {
  const next = {};
  for (const key of UPDATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      next[key] = patch[key];
    }
  }
  return next;
}

function isIntentMetadataPatch(patch) {
  if (!hasOnlyAllowedKeys(patch, INTENT_METADATA_KEYS)) {
    return false;
  }
  if (
    patch.status !== undefined &&
    patch.status !== "paused" &&
    patch.status !== "blocked"
  ) {
    return false;
  }
  return true;
}

function identityChanged(current, patch, field) {
  return (
    current !== null &&
    Object.prototype.hasOwnProperty.call(patch, field) &&
    patch[field] !== current
  );
}

function completedActionIds(state) {
  const ids = new Set();
  for (const entry of state.history) {
    if (entry.actionStatus === "outcome" && entry.actionId !== null) {
      ids.add(entry.actionId);
    }
  }
  return ids;
}

async function writeCheckpoint(statePath, state) {
  await atomicWrite(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

function currentPersist() {
  if (persistForTests !== null) {
    return persistForTests;
  }
  return {
    writeFile: (handle, contents) => handle.writeFile(contents, "utf8"),
    rename,
  };
}

async function atomicWrite(targetPath, contents) {
  await mkdir(dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.${process.pid}.${randomBytes(16).toString("hex")}.tmp`;
  const persist = currentPersist();
  let handle = null;
  let created = false;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    created = true;
    await persist.writeFile(handle, contents);
    await handle.close();
    handle = null;
    await persist.rename(temporaryPath, targetPath);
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

function hasUnfinishedIntent(state) {
  return state.pendingAction !== null && state.pendingAction.status === "intent";
}

function logRefFrom(state) {
  if (state.pendingAction !== null && state.pendingAction.logRef !== null) {
    return state.pendingAction.logRef;
  }
  if (state.testEvidence !== null && state.testEvidence.logRef !== null) {
    return state.testEvidence.logRef;
  }
  return null;
}

function requireAbsolute(value, field) {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new Error(`Run state ${field} must be an absolute path`);
  }
  return resolve(value);
}

function requireSafeId(value, field) {
  if (!isSafeIdentifier(value)) {
    throw new Error(`Run state ${field} must be a safe identifier`);
  }
}

function optionalText(value) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error("Run state optional text must be a string");
  }
  return value;
}

function normalizePlanHash(value) {
  if (typeof value !== "string" || !PLAN_HASH_PATTERN.test(value)) {
    return null;
  }
  return value;
}

function isPlanHash(value) {
  return typeof value === "string" && PLAN_HASH_PATTERN.test(value);
}

function isOptionalText(value) {
  return value === null || typeof value === "string";
}

function isNonblank(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isOptionalSha(value) {
  return value === null || (typeof value === "string" && SHA_PATTERN.test(value));
}

function isAttemptCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function isOptionalBudget(value) {
  if (value === null) {
    return true;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  if (hasExactKeys(value, ["remaining", "limit"])) {
    return isOptionalNumber(value.remaining) && isOptionalNumber(value.limit);
  }
  return (
    hasExactKeys(value, [
      "remaining",
      "limit",
      "maxAttempts",
      "usedInvocations",
      "reserved",
      "usage",
    ]) &&
    isOptionalNumber(value.remaining) &&
    isOptionalNumber(value.limit) &&
    isOptionalNumber(value.maxAttempts) &&
    isOptionalNumber(value.usedInvocations) &&
    isOptionalNumber(value.reserved) &&
    isOptionalUsage(value.usage)
  );
}

function isOptionalUsage(value) {
  if (value === null) {
    return true;
  }
  return (
    typeof value === "object" &&
    !Array.isArray(value) &&
    hasExactKeys(value, ["inputTokens", "outputTokens", "totalTokens", "cost"]) &&
    isOptionalNumber(value.inputTokens) &&
    isOptionalNumber(value.outputTokens) &&
    isOptionalNumber(value.totalTokens) &&
    isOptionalNumber(value.cost)
  );
}

function isOptionalNumber(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isOptionalDecision(value) {
  if (value === null) {
    return true;
  }
  return (
    typeof value === "object" &&
    !Array.isArray(value) &&
    hasExactKeys(value, ["decisionId", "logRef"]) &&
    isSafeIdentifier(value.decisionId) &&
    isOptionalText(value.logRef)
  );
}

function isOptionalAction(value) {
  if (value === null) {
    return true;
  }
  if (
    typeof value !== "object" ||
    Array.isArray(value) ||
    !hasExactKeys(value, [
      "actionId",
      "kind",
      "status",
      "logRef",
      "recordedAt",
      "outcome",
    ]) ||
    !isSafeIdentifier(value.actionId) ||
    !isNonblank(value.kind) ||
    (value.status !== "intent" && value.status !== "outcome") ||
    !isOptionalText(value.logRef) ||
    !isUtcInstant(value.recordedAt)
  ) {
    return false;
  }
  if (value.status === "intent") {
    return value.outcome === null;
  }
  return isOutcomeMetadata(value.outcome);
}

function isOutcomeMetadata(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  const allowed =
    hasExactKeys(value, ["result", "recordedAt"]) ||
    hasExactKeys(value, ["result", "recordedAt", "hash"]);
  return (
    allowed &&
    keys.length > 0 &&
    isNonblank(value.result) &&
    isUtcInstant(value.recordedAt) &&
    (value.hash === undefined ||
      (typeof value.hash === "string" && PLAN_HASH_PATTERN.test(value.hash)))
  );
}

function isOptionalEvidence(value) {
  if (value === null) {
    return true;
  }
  return (
    typeof value === "object" &&
    !Array.isArray(value) &&
    hasExactKeys(value, ["logRef", "hash", "passed", "failed"]) &&
    isOptionalText(value.logRef) &&
    (value.hash === null ||
      (typeof value.hash === "string" && PLAN_HASH_PATTERN.test(value.hash))) &&
    isAttemptCount(value.passed) &&
    isAttemptCount(value.failed)
  );
}

function isOptionalVerdict(value) {
  return (
    value === null ||
    value === "PASS" ||
    value === "CHANGES_REQUESTED" ||
    value === "BLOCKED"
  );
}

function isOptionalInstant(value) {
  return value === null || isUtcInstant(value);
}

function isUtcInstant(value) {
  if (typeof value !== "string" || !UTC_INSTANT.test(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return false;
  }
  const date = new Date(parsed);
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day
  );
}

function hasExactKeys(value, allowed) {
  const keys = Object.keys(value);
  return keys.length === allowed.length && allowed.every((key) => keys.includes(key));
}

function hasOnlyAllowedKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function containsForbidden(value) {
  if (value === null || typeof value !== "object") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(containsForbidden);
  }
  return Object.keys(value).some(
    (key) => FORBIDDEN_KEYS.includes(key) || containsForbidden(value[key]),
  );
}

function isEnoent(error) {
  return error && typeof error === "object" && error.code === "ENOENT";
}

function fail(reason) {
  return { ok: false, reason };
}

function nowIso() {
  return new Date().toISOString();
}
