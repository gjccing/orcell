import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isSafeIdentifier } from "./plan.mjs";

const SCHEMA_VERSION = 1;
const UTC_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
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

export function runStateDirectory(workspaceRoot, planId, runId) {
  const root = requireWorkspaceRoot(workspaceRoot);
  requireSafeId(planId, "planId");
  requireSafeId(runId, "runId");
  const directory = resolve(root, ".workflow", "development", planId, runId);
  const allowed = resolve(root, ".workflow", "development");
  if (directory !== allowed && !directory.startsWith(`${allowed}${sep}`)) {
    throw new Error("Run state path escaped the development state directory");
  }
  return directory;
}

export async function loadRun(request) {
  const location = locate(request);
  const loaded = await readState(location.statePath);
  if (!loaded.ok) {
    return loaded;
  }
  if (
    request.planHash !== undefined &&
    loaded.state.planHash !== request.planHash
  ) {
    return {
      ok: false,
      reason: "plan_changed",
      state: loaded.state,
      unfinishedIntent: hasUnfinishedIntent(loaded.state),
    };
  }
  return {
    ok: true,
    state: loaded.state,
    unfinishedIntent: hasUnfinishedIntent(loaded.state),
  };
}

export async function initializeRun(request) {
  const location = locate(request);
  if (typeof request.planHash !== "string" || request.planHash.trim() === "") {
    return fail("invalid_request");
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

  const existing = await readState(location.statePath);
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
    planHash: request.planHash,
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
  };

  try {
    await writeState(location.statePath, state);
    await appendHistory(location.historyPath, {
      at: timestamp,
      event: "initialized",
      status: state.status,
      logRef: null,
    });
  } catch {
    return fail("persist_failed");
  }

  return { ok: true, state, unfinishedIntent: false };
}

export async function updateRun(request) {
  const current = await loadMutable(request);
  if (!current.ok) {
    return current;
  }
  if (hasUnfinishedIntent(current.state) && request.allowUnfinishedIntent !== true) {
    return {
      ok: false,
      reason: "unfinished_intent",
      state: current.state,
      unfinishedIntent: true,
    };
  }

  const patch = request.patch;
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    return fail("invalid_request");
  }
  if (containsForbidden(patch) || !hasOnlyAllowedKeys(patch, UPDATE_KEYS)) {
    return fail("invalid_patch");
  }

  const next = {
    ...current.state,
    ...normalizePatch(patch),
    updatedAt: nowIso(),
  };
  const checked = validateState(next);
  if (!checked.ok) {
    return fail("invalid_patch");
  }

  try {
    await writeState(current.location.statePath, checked.state);
    await appendHistory(current.location.historyPath, {
      at: checked.state.updatedAt,
      event: "updated",
      status: checked.state.status,
      logRef: logRefFrom(checked.state),
    });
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

  const timestamp = nowIso();
  const next = {
    ...current.state,
    pendingAction: {
      actionId: intent.actionId,
      kind: intent.kind,
      status: "intent",
      logRef: optionalText(intent.logRef),
      recordedAt: timestamp,
      outcome: null,
    },
    updatedAt: timestamp,
  };

  try {
    await writeState(current.location.statePath, next);
    await appendHistory(current.location.historyPath, {
      at: timestamp,
      event: "intent",
      status: next.status,
      logRef: next.pendingAction.logRef,
    });
  } catch {
    return fail("persist_failed");
  }

  return { ok: true, state: next, unfinishedIntent: true };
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
    !isNonblank(outcome.result)
  ) {
    return fail("invalid_outcome");
  }

  const timestamp = nowIso();
  const next = {
    ...current.state,
    pendingAction: {
      ...current.state.pendingAction,
      status: "outcome",
      logRef: optionalText(outcome.logRef) ?? current.state.pendingAction.logRef,
      outcome: {
        result: outcome.result,
        recordedAt: timestamp,
      },
    },
    updatedAt: timestamp,
  };

  try {
    await writeState(current.location.statePath, next);
    await appendHistory(current.location.historyPath, {
      at: timestamp,
      event: "outcome",
      status: next.status,
      logRef: next.pendingAction.logRef,
    });
  } catch {
    return fail("persist_failed");
  }

  return { ok: true, state: next, unfinishedIntent: false };
}

export async function loadHistory(request) {
  const location = locate(request);
  try {
    const text = await readFile(location.historyPath, "utf8");
    const entries = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === "") {
        continue;
      }
      try {
        entries.push(JSON.parse(line));
      } catch {
        return fail("invalid_history");
      }
    }
    return { ok: true, entries };
  } catch (error) {
    if (isEnoent(error)) {
      return { ok: true, entries: [] };
    }
    return fail("persist_failed");
  }
}

async function loadMutable(request) {
  const loaded = await loadRun(request);
  if (!loaded.ok) {
    return loaded;
  }
  if (loaded.state.status === "completed" && request.allowCompleted !== true) {
    return { ok: false, reason: "completed_run", state: loaded.state };
  }
  return { ...loaded, location: locate(request) };
}

function locate(request) {
  if (request === null || typeof request !== "object") {
    throw new Error("Run state request must be an object");
  }
  const directory = runStateDirectory(
    request.workspaceRoot,
    request.planId,
    request.runId,
  );
  return {
    planId: request.planId,
    runId: request.runId,
    directory,
    statePath: join(directory, "state.json"),
    historyPath: join(directory, "history.jsonl"),
  };
}

async function readState(statePath) {
  let text;
  try {
    text = await readFile(statePath, "utf8");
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
    typeof value.planHash !== "string" ||
    value.planHash.trim() === "" ||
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
    !isUtcInstant(value.updatedAt)
  ) {
    return { ok: false, reason: "invalid_state" };
  }
  return { ok: true, state: value };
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

async function writeState(statePath, state) {
  await atomicWrite(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

async function appendHistory(historyPath, entry) {
  let previous = "";
  try {
    previous = await readFile(historyPath, "utf8");
  } catch (error) {
    if (!isEnoent(error)) {
      throw error;
    }
  }
  const next = `${previous}${JSON.stringify(entry)}\n`;
  await atomicWrite(historyPath, next);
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

function requireWorkspaceRoot(workspaceRoot) {
  if (typeof workspaceRoot !== "string" || !isAbsolute(workspaceRoot)) {
    throw new Error("Run state workspaceRoot must be an absolute path");
  }
  return resolve(workspaceRoot);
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
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    hasExactKeys(value, ["remaining", "limit"]) &&
    isOptionalNumber(value.remaining) &&
    isOptionalNumber(value.limit)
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
  return (
    value.outcome !== null &&
    typeof value.outcome === "object" &&
    !Array.isArray(value.outcome) &&
    hasExactKeys(value.outcome, ["result", "recordedAt"]) &&
    isNonblank(value.outcome.result) &&
    isUtcInstant(value.outcome.recordedAt)
  );
}

function isOptionalEvidence(value) {
  if (value === null) {
    return true;
  }
  return (
    typeof value === "object" &&
    !Array.isArray(value) &&
    hasExactKeys(value, ["logRef", "passed", "failed"]) &&
    isOptionalText(value.logRef) &&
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
