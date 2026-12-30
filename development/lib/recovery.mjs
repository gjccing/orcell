const UTC_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAX_TIME_MS = 8.64e15;
const DEFAULT_SHORT_WAIT_MS = 60_000;
const DEFAULT_BACKOFF_MS = [1_000, 2_000, 4_000];
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

let clockForTests = null;

export function setRecoveryClockForTest(clock) {
  clockForTests = clock;
}

export function currentClock() {
  if (clockForTests !== null) {
    return clockForTests;
  }
  return {
    now: () => Date.now(),
    sleep: defaultSleep,
  };
}

export function parseUtcInstant(value) {
  if (typeof value !== "string" || !UTC_INSTANT.test(value)) {
    return null;
  }

  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }

  const date = new Date(parsed);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }

  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return value;
}

export function retryAtFromSeconds(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }

  const millis = currentClock().now() + value * 1000;
  if (!Number.isFinite(millis) || Math.abs(millis) > MAX_TIME_MS) {
    return null;
  }

  const date = new Date(millis);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }

  try {
    return date.toISOString();
  } catch {
    return null;
  }
}

export function decideRecovery(request) {
  const now = request.now ?? currentClock().now();
  const shortWaitMs = request.shortWaitMs ?? DEFAULT_SHORT_WAIT_MS;
  const attempt = Number.isInteger(request.attempt) ? request.attempt : 0;
  const maxAttempts = Number.isInteger(request.maxAttempts)
    ? request.maxAttempts
    : 0;
  const failure = request.failure ?? null;
  const unfinishedIntent = request.unfinishedIntent === true;
  const uncertain = request.uncertain === true;

  if (unfinishedIntent || uncertain) {
    return decision("blocked", {
      reason: unfinishedIntent ? "unfinished_intent" : "uncertain_result",
    });
  }

  if (request.budgetExhausted === true) {
    return decision("pause", { reason: "budget_exhausted" });
  }

  if (failure === null || typeof failure !== "object") {
    return decision("blocked", { reason: "unknown_failure" });
  }

  if (failure.kind === "unknown_failure") {
    return decision("blocked", { reason: "unknown_failure" });
  }

  if (failure.kind === "quota_exhausted" || failure.kind === "rate_limited") {
    const retryAt = parseUtcInstant(failure.retryAt);
    if (retryAt === null) {
      return decision("pause", {
        reason: "unknown_recovery_time",
        resumeAt: null,
      });
    }
    const waitMs = Date.parse(retryAt) - now;
    if (!Number.isFinite(waitMs) || waitMs > MAX_WAIT_MS) {
      return decision("pause", {
        reason: "unknown_recovery_time",
        resumeAt: retryAt,
      });
    }
    if (waitMs <= 0) {
      return retryDecision(request, attempt, maxAttempts, {
        reason: "retry_due",
        retryAt,
        waitMs: 0,
      });
    }
    if (waitMs <= shortWaitMs) {
      return retryDecision(request, attempt, maxAttempts, {
        reason: "short_wait",
        retryAt,
        waitMs,
        action: "wait",
      });
    }
    return decision("pause", {
      reason: "long_wait",
      resumeAt: retryAt,
    });
  }

  if (failure.kind === "network_error") {
    const backoff = backoffMs(attempt, request.backoffMs);
    return retryDecision(request, attempt, maxAttempts, {
      reason: "transient_retry",
      waitMs: backoff,
    });
  }

  if (typeof failure.kind === "string" && failure.kind !== "") {
    return decision("blocked", { reason: failure.kind });
  }

  return decision("blocked", { reason: "unknown_failure" });
}

export async function waitForRecovery(request, signal) {
  const clock = request.clock ?? currentClock();
  const waitMs = request.waitMs ?? 0;
  if (!isLegalWait(waitMs)) {
    return { ok: false, reason: "invalid_wait", waitedMs: 0 };
  }
  if (waitMs === 0) {
    throwIfAborted(signal);
    return { ok: true, waitedMs: 0 };
  }
  await clock.sleep(waitMs, signal);
  throwIfAborted(signal);
  return { ok: true, waitedMs: waitMs };
}

function retryDecision(request, attempt, maxAttempts, extras) {
  if (request.safeToRetry !== true || request.previousInvocationComplete !== true) {
    return decision("blocked", { reason: "uncertain_result" });
  }
  if (request.budgetExhausted === true) {
    return decision("pause", { reason: "budget_exhausted" });
  }
  if (attempt >= maxAttempts) {
    return decision("pause", { reason: "retry_limit" });
  }
  if (extras.action === "wait") {
    return decision("wait", extras);
  }
  return decision("retry", extras);
}

function isLegalWait(waitMs) {
  return (
    typeof waitMs === "number" &&
    Number.isFinite(waitMs) &&
    waitMs >= 0 &&
    waitMs <= MAX_WAIT_MS
  );
}

function decision(action, extras) {
  return {
    action,
    reason: extras.reason,
    retryAt: extras.retryAt ?? null,
    resumeAt: extras.resumeAt ?? extras.retryAt ?? null,
    waitMs: extras.waitMs ?? 0,
  };
}

function backoffMs(attempt, configured) {
  const table = Array.isArray(configured) && configured.length > 0
    ? configured
    : DEFAULT_BACKOFF_MS;
  const index = Math.min(Math.max(attempt, 0), table.length - 1);
  const value = table[index];
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_BACKOFF_MS[0];
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason;
  }
}

async function defaultSleep(ms, signal) {
  throwIfAborted(signal);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
