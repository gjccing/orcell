import { appendFileSync, mkdirSync, createWriteStream, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { finished } from "node:stream/promises";

const SECRET_KEY =
  /^(api[_-]?key|authorization|password|secret|token|lockOwnerToken|accessToken|refreshToken|botToken)$/i;
const SECRET_KEY_SUFFIX = /(?:^|[_-])(api[_-]?key|authorization|password|secret|token)$/i;

export function redactLogValue(value, seen = new WeakSet()) {
  if (typeof value === "string") {
    return value
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/\b(api[_-]?key|token|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]");
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactLogValue(item, seen));
  }
  const redacted = {};
  for (const [key, child] of Object.entries(value)) {
    redacted[key] = isSecretKey(key) ? "[redacted]" : redactLogValue(child, seen);
  }
  return redacted;
}

let developmentLogPath = null;
let hostBound = false;
let pendingEvents = null;

export function bindDevelopmentLog(logPath) {
  developmentLogPath = logPath;
  hostBound = logPath != null;
}

// The log that `orcell exec` opened for the run hosted by this process.
export function hostRunLogPath(directory) {
  const wanted = canonicalDirectory(directory);
  const inside = (path) => typeof path === "string" && canonicalDirectory(dirname(path)) === wanted;
  if (hostBound) return inside(developmentLogPath) ? developmentLogPath : null;
  const active = [...(globalThis[Symbol.for("orcell.activeRunLogs")] ?? [])].filter(inside);
  return active.at(-1) ?? null;
}

// Attach diagnostics to the hosting run's log before initialization starts.
export function attachHostRunLog(cwd) {
  if (hostBound) return;
  developmentLogPath = hostRunLogPath(resolve(cwd, ".workflow"));
  pendingEvents = developmentLogPath === null ? [] : null;
}

export function attachDevelopmentRunLog(cwd, runId) {
  if (hostBound) return developmentLogPath;
  const directory = resolve(cwd, ".workflow");
  developmentLogPath = hostRunLogPath(directory) ?? resolve(directory, `${runId}.jsonl`);
  const buffered = pendingEvents ?? [];
  pendingEvents = null;
  for (const event of buffered) appendDiagnostic(event);
  return developmentLogPath;
}

export function detachDevelopmentRunLog() {
  if (hostBound) return;
  developmentLogPath = null;
  pendingEvents = null;
}

export function canonicalDirectory(directory) {
  try {
    return realpathSync(directory);
  } catch {
    return resolve(directory);
  }
}

export function writeDevelopmentLog(record) {
  try {
    if (developmentLogPath == null && pendingEvents === null) return;
    const line = serialize(redactLogValue({
      schemaVersion: 2,
      timestamp: new Date().toISOString(),
      ...record,
    })) + "\n";
    if (developmentLogPath == null) pendingEvents.push(line);
    else appendDiagnostic(line);
  } catch {
    // Logging must not replace the workflow result.
  }
}

function appendDiagnostic(line) {
  try {
    mkdirSync(dirname(developmentLogPath), { recursive: true });
    appendFileSync(developmentLogPath, line, { mode: 0o600 });
  } catch {
    // Logging must not replace the workflow result.
  }
}

export function createRedactedLogSink(logPath) {
  mkdirSync(dirname(logPath), { recursive: true });
  const stream = createWriteStream(logPath, { flags: "a", mode: 0o600 });
  const closed = finished(stream);
  return {
    write(event) {
      stream.write(serialize(event) + "\n");
    },
    async flush() {
      await new Promise((resolve, reject) => {
        stream.write("", (error) => (error ? reject(error) : resolve()));
      });
    },
    async close() {
      stream.end();
      await closed;
    },
  };
}

export function isSecretKey(key) {
  return SECRET_KEY.test(key) || SECRET_KEY_SUFFIX.test(key);
}

function serialize(event) {
  try {
    return JSON.stringify(redactLogValue(event));
  } catch {
    return JSON.stringify({
      ...redactLogValue({
        schemaVersion: event?.schemaVersion,
        runId: event?.runId,
        entryPath: event?.entryPath,
        sequence: event?.sequence,
        timestamp: event?.timestamp,
        type: event?.type,
      }),
      valuesOmitted: true,
    });
  }
}
