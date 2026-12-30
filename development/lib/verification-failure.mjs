import { readFile } from "./run-files.mjs";

// Both streams share one prompt budget. Full verification logs remain in the
// controller's run log; the cloud agent receives only diagnostic evidence.
export const FAILURE_EXCERPT_BYTES = 8_192;
const MAX_LINES = 48;
const MAX_LINE_BYTES = 768;
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const PASS_LINE = /^\s*(?:✔\s|ok\s+\d+\b|#\s*(?:pass|tests|duration_ms)\s+|ℹ\s*(?:pass|tests|duration_ms)\s+)/;
const DIAGNOSTIC = /(?:^\s*(?:✖\s|not ok\b|FAIL\b|(?:\[?error\]?|fatal)\s*[: ]|Error\b)|\berror TS\d+\b|\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|ERR_[A-Z0-9_]+|ELIFECYCLE)\b|^\s*(?:expected|actual|operator|stack|location|failureType|error|code):)/i;

export async function summarizeVerificationFailure(results, reason = "check_failed") {
  if (!Array.isArray(results) || results.length === 0) {
    return {
      command: null, exitCode: null, status: "failed", reason,
      excerpt: "verification produced no command results",
      stdoutRef: null, stderrRef: null,
    };
  }
  const failed = [...results].reverse().find((result) => result.status !== "passed")
    ?? results[results.length - 1];
  const [stderr, stdout] = await Promise.all([
    readLog(failed.stderrRef), readLog(failed.stdoutRef),
  ]);
  const streams = [["stderr", stderr], ["stdout", stdout]].filter(([, value]) => value.trim() !== "");
  const note = [
    failed.truncated ? "Captured log was truncated by the controller." : "",
    failed.logIncomplete ? "Captured log is incomplete." : "",
  ].filter(Boolean).join("\n");
  const budget = FAILURE_EXCERPT_BYTES - Buffer.byteLength(note) - 64;
  const perStream = Math.floor(budget / Math.max(1, streams.length));
  const excerpt = [note, ...streams.map(([name, value]) =>
    `[${name}]\n${selectFailureExcerpt(value, perStream)}`,
  )].filter(Boolean).join("\n").trim();
  return {
    command: failed.command ?? null,
    exitCode: failed.exitCode ?? null,
    status: failed.status ?? "failed",
    reason,
    excerpt: excerpt || "verification failed without captured output",
    stdoutRef: failed.stdoutRef ?? null,
    stderrRef: failed.stderrRef ?? null,
  };
}

async function readLog(path) {
  if (typeof path !== "string") return "";
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

export function selectFailureExcerpt(text, byteLimit = FAILURE_EXCERPT_BYTES) {
  const lines = text.replace(ANSI, "").split(/\r?\n/);
  const anchors = [];
  const useful = [];
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "" || PASS_LINE.test(line)) continue;
    useful.push(index);
    if (DIAGNOSTIC.test(line)) anchors.push(index);
  }
  // Prioritize failed test names and error diagnostics (not the tail of a
  // thousands-line successful test run). Keep both early and late failures.
  const selectedAnchors = anchors.length > 16 ? [...anchors.slice(0, 8), ...anchors.slice(-8)] : anchors;
  const selected = new Map();
  let remaining = Math.max(0, byteLimit - 120);
  const add = (index) => {
    if (selected.has(index) || selected.size >= MAX_LINES || remaining <= 16) return;
    const line = lines[index];
    if (!line || line.trim() === "" || PASS_LINE.test(line)) return;
    const value = clipLine(line, Math.min(MAX_LINE_BYTES, remaining - 1));
    if (value === "") return;
    selected.set(index, value);
    remaining -= Buffer.byteLength(value) + 1;
  };
  if (anchors.length > 0) {
    for (const index of selectedAnchors) add(index);
    // Interleave context around diagnostic lines so one stack trace cannot
    // consume the entire budget. Preserve original ordering for the recipient.
    for (let offset = 1; offset <= 6; offset += 1) {
      for (const index of selectedAnchors) {
        if (offset <= 2) add(index - offset);
        add(index + offset);
      }
    }
  } else {
    // Unknown tool format: retain a small beginning and tail, not the whole log.
    for (const index of [...useful.slice(0, 4), ...useful.slice(-12)]) add(index);
  }
  const omitted = selected.size !== useful.length;
  const output = [...selected.entries()].sort(([a], [b]) => a - b).map(([, line]) => line);
  if (omitted) output.push("[Other output omitted; full log retained by controller.]");
  return output.join("\n");
}

function clipLine(line, maxBytes) {
  const bytes = Buffer.from(line);
  if (bytes.length <= maxBytes) return line;
  const suffix = " … [clipped]";
  let end = Math.max(0, maxBytes - Buffer.byteLength(suffix));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return end > 0 ? bytes.subarray(0, end).toString("utf8") + suffix : "";
}
