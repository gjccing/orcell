import { currentClock, parseUtcInstant, retryAtFromSeconds } from "./recovery.mjs";

const QUOTA_CODES = new Set([
  "usage_limit_exceeded",
  "session_budget_exceeded",
  "insufficient_quota",
  "credit_balance_exhausted",
  "quota_exhausted",
]);
const RATE_LIMIT_CODES = new Set(["rate_limit_exceeded", "rate_limited"]);
const NETWORK_CODES = new Set([
  "http_connection_failed",
  "response_stream_connection_failed",
  "response_stream_disconnected",
]);
const MESSAGE_LIMIT = 500;

export function classifyProviderFailure({
  code = null,
  retryAt = null,
  message = null,
  now = null,
} = {}) {
  const text = boundProviderMessage(message);
  const inferredCode = typeof code === "string" && code.trim() !== "" ? code : inferCodeFromMessage(text);
  const resolvedRetryAt = parseUtcInstant(retryAt) ?? retryAtFromMessage(text, now);
  if (inferredCode !== null && QUOTA_CODES.has(inferredCode)) {
    return failure("quota_exhausted", resolvedRetryAt, inferredCode, text);
  }
  if (inferredCode !== null && RATE_LIMIT_CODES.has(inferredCode)) {
    return failure("rate_limited", resolvedRetryAt, inferredCode, text);
  }
  if (inferredCode !== null && NETWORK_CODES.has(inferredCode)) {
    return failure("network_error", resolvedRetryAt, inferredCode, text);
  }
  if (text !== null) {
    return failure("provider_error", resolvedRetryAt, inferredCode ?? "provider_message", text);
  }
  return failure("unknown_failure", null, typeof inferredCode === "string" ? inferredCode : "turn_failed", null);
}

export function classifyProviderEvents(events, now = null) {
  if (!Array.isArray(events)) return null;
  let selected = null;
  for (const event of events) {
    if (event?.type !== "error" && event?.type !== "turn.failed") continue;
    const next = classifyProviderFailure({
      code: readErrorCode(event),
      retryAt: readRetryAt(event, now),
      message: readErrorMessage(event),
      now,
    });
    if (selected === null || failureRank(next.kind) > failureRank(selected.kind)) {
      selected = next;
    }
  }
  return selected;
}

export function reclassifyStoredFailure(failure, response, endedAt = null) {
  if (failure !== null && typeof failure === "object" && failure.kind !== "unknown_failure") {
    return withMessage(failure);
  }
  const classified = classifyProviderEvents(
    Array.isArray(response) ? response : [],
    endedAt,
  );
  if (classified !== null && classified.kind !== "unknown_failure") {
    return classified;
  }
  if (classified?.message) {
    return classified;
  }
  return failure ?? { kind: "unknown_failure", retryAt: null, detail: "unknown_failure" };
}

export function boundProviderMessage(message) {
  if (typeof message !== "string") return null;
  const trimmed = message.replace(/\s+/g, " ").trim();
  if (trimmed === "") return null;
  return trimmed.length > MESSAGE_LIMIT ? `${trimmed.slice(0, MESSAGE_LIMIT)}…` : trimmed;
}

function failure(kind, retryAt, detail, message) {
  const result = { kind, retryAt: retryAt ?? null, detail };
  if (message !== null) result.message = message;
  return result;
}

function withMessage(failure) {
  const message = boundProviderMessage(failure.message);
  return message === null ? failure : { ...failure, message };
}

function inferCodeFromMessage(message) {
  if (typeof message !== "string") return null;
  if (/\busage limit\b|\binsufficient[_ ]quota\b|\bquota exceeded\b|\bcredit balance\b/i.test(message)) {
    return "usage_limit_exceeded";
  }
  if (/\brate limit/i.test(message) || /\btoo many requests\b/i.test(message)) {
    return "rate_limit_exceeded";
  }
  return null;
}

function retryAtFromMessage(message, at = null) {
  if (typeof message !== "string") return null;
  const iso = message.match(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z\b/);
  if (iso) {
    const parsed = parseUtcInstant(iso[0]);
    if (parsed !== null) return parsed;
  }
  const clock = message.match(/\b(?:try again|retry)\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(AM|PM)\b/i);
  if (clock === null) return null;
  let hour = Number(clock[1]);
  const minute = Number(clock[2] ?? "0");
  const meridiem = clock[3].toUpperCase();
  if (!Number.isInteger(hour) || hour < 1 || hour > 12 || minute > 59) return null;
  if (meridiem === "PM" && hour < 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;
  const nowMs = referenceNow(at);
  const now = new Date(nowMs);
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return Number.isFinite(candidate.getTime()) ? candidate.toISOString() : null;
}

function referenceNow(at) {
  if (typeof at === "number" && Number.isFinite(at)) return at;
  if (typeof at === "string") {
    const parsed = Date.parse(at);
    if (Number.isFinite(parsed)) return parsed;
  }
  return currentClock().now();
}

function readErrorCode(event) {
  if (typeof event.code === "string" && event.code.trim() !== "") return event.code;
  if (event.error && typeof event.error === "object" && typeof event.error.code === "string") {
    return event.error.code;
  }
  return null;
}

function readErrorMessage(event) {
  if (typeof event.message === "string" && event.message.trim() !== "") return event.message;
  if (event.error && typeof event.error === "object" && typeof event.error.message === "string") {
    return event.error.message;
  }
  return null;
}

function readRetryAt(event, now = null) {
  const error = event.error && typeof event.error === "object" ? event.error : null;
  for (const value of [event.retryAt, event.reset_at, error?.retryAt, error?.reset_at]) {
    const parsed = parseUtcInstant(value);
    if (parsed !== null) return parsed;
  }
  for (const value of [event.retry_after_seconds, error?.retry_after_seconds]) {
    const retryAt = retryAtFromSeconds(value);
    if (retryAt !== null) return retryAt;
  }
  return retryAtFromMessage(readErrorMessage(event), now);
}

function failureRank(kind) {
  if (kind === "quota_exhausted") return 3;
  if (kind === "rate_limited") return 2;
  if (kind === "network_error") return 1;
  if (kind === "provider_error") return 0;
  return -1;
}
