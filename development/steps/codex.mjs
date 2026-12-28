import { spawn } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { getSignal } from "orcell/runtime";

const DEFAULT_EXECUTABLE = "codex";
const OUTPUT_LIMIT_BYTES = 1_048_576;
const STOP_GRACE_MS = 2_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;

const QUOTA_CODES = new Set([
  "usage_limit_exceeded",
  "session_budget_exceeded",
  "insufficient_quota",
  "credit_balance_exhausted",
]);
const RATE_LIMIT_CODES = new Set(["rate_limit_exceeded"]);
const NETWORK_CODES = new Set([
  "http_connection_failed",
  "response_stream_connection_failed",
  "response_stream_disconnected",
]);

let executableForTests = null;

export function setCodexAdapterExecutableForTest(executable) {
  executableForTests = executable;
}

export default async function codexAdapter(input) {
  const request = await readRequest(input);
  const signal = getSignal();
  throwIfAborted(signal);

  const schemaDirectory = await mkdtemp(join(tmpdir(), "orcell-codex-schema-"));
  const schemaPath = join(schemaDirectory, "output-schema.json");

  try {
    await writeFile(schemaPath, JSON.stringify(schemaFor(request.role), null, 2));
    const built = await buildPrompt(request, signal);
    if (!built.ok) {
      return failureResult(request, built.failure);
    }
    const prompt = built.prompt;
    const executable = executableForTests ?? DEFAULT_EXECUTABLE;
    const args = [
      "exec",
      "-",
      "--sandbox",
      "read-only",
      "-c",
      "approval_policy=never",
      "--output-schema",
      schemaPath,
      "--json",
      "--color",
      "never",
      "-C",
      request.cwd,
      "--ephemeral",
    ];

    const processResult = await runCodex({
      executable,
      args,
      cwd: request.cwd,
      prompt,
      signal,
    });

    if (!processResult.ok) {
      return failureResult(request, processResult.failure);
    }

    const parsed = parseStructuredOutput(processResult.stdout, request);
    if (!parsed.ok) {
      return failureResult(request, parsed.failure);
    }

    return {
      ok: true,
      role: request.role,
      phase: request.phase,
      output: parsed.output,
    };
  } finally {
    await rm(schemaDirectory, { recursive: true, force: true });
  }
}

async function readRequest(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Codex adapter input must be an object");
  }

  const role = input.role;
  if (role !== "planner" && role !== "reviewer") {
    throw new Error("Codex adapter role must be planner or reviewer");
  }

  const phase = input.phase;
  if (typeof phase !== "string" || phase.trim() === "") {
    throw new Error("Codex adapter phase must be a nonblank string");
  }

  const prompt = input.prompt;
  if (typeof prompt !== "string" || prompt.trim() === "") {
    throw new Error("Codex adapter prompt must be a nonblank string");
  }

  const cwd = input.cwd;
  if (typeof cwd !== "string" || cwd.trim() === "" || !isAbsolute(cwd)) {
    throw new Error("Codex adapter cwd must be an absolute project directory");
  }

  let stats;
  try {
    stats = await stat(cwd);
  } catch {
    throw new Error("Codex adapter cwd must be an existing project directory");
  }
  if (!stats.isDirectory()) {
    throw new Error("Codex adapter cwd must be an existing project directory");
  }

  const request = { role, phase, prompt, cwd };

  if (role === "reviewer") {
    const baseSha = normalizeSha(input.baseSha, "baseSha");
    const candidateSha = normalizeSha(input.candidateSha, "candidateSha");
    request.baseSha = baseSha;
    request.candidateSha = candidateSha;
  }

  return request;
}

function normalizeSha(value, field) {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw new Error(`Codex adapter ${field} must be a 40-character git SHA`);
  }
  return value.toLowerCase();
}

async function buildPrompt(request, signal) {
  const lines = [
    `Role: ${request.role}`,
    `Phase: ${request.phase}`,
    "Return only JSON that matches the supplied output schema.",
    "Do not modify the working tree.",
  ];

  if (request.role === "planner") {
    lines.push(
      "Read the confirmed phase specification and relevant design decisions.",
      "If a decision is still open, return status decision_request.",
      "Otherwise return status ready and a self-contained Cursor implementation prompt.",
    );
  } else {
    const diff = await readDiff(request, signal);
    if (!diff.ok) {
      return diff;
    }
    lines.push(
      "Read development/roles/reviewer.md and follow that reviewer role.",
      "Perform only a static review of the supplied base..candidate diff.",
      "Do not execute project code or tests.",
      "Do not edit files.",
      `Base SHA: ${request.baseSha}`,
      `Candidate SHA: ${request.candidateSha}`,
      "----- BEGIN DIFF -----",
      diff.stdout,
      "----- END DIFF -----",
    );
  }

  lines.push("----- BEGIN CALLER PROMPT -----", request.prompt, "----- END CALLER PROMPT -----");
  return { ok: true, prompt: lines.join("\n") };
}

async function readDiff(request, signal) {
  const baseCommit = await resolveCommit(request.cwd, request.baseSha, signal);
  const candidateCommit = await resolveCommit(
    request.cwd,
    request.candidateSha,
    signal,
  );
  if (baseCommit === null || candidateCommit === null) {
    return diffFailure("diff_unavailable");
  }

  const head = await resolveCommit(request.cwd, "HEAD", signal);
  if (head !== candidateCommit) {
    return diffFailure("worktree_mismatch");
  }

  const status = await runGit(request.cwd, [
    "status",
    "--porcelain",
    "--untracked-files=all",
  ], signal);
  if (!status.ok || status.stdout.trim() !== "") {
    return diffFailure("worktree_mismatch");
  }

  return runGit(request.cwd, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--end-of-options",
    baseCommit,
    candidateCommit,
    "--",
  ], signal);
}

function diffFailure(detail) {
  return {
    ok: false,
    failure: {
      kind: "unknown_failure",
      retryAt: null,
      detail,
    },
  };
}

async function resolveCommit(cwd, revision, signal) {
  const result = await runGit(cwd, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${revision}^{commit}`,
  ], signal);
  if (!result.ok) {
    return null;
  }
  const resolved = result.stdout.trim().toLowerCase();
  if (!SHA_PATTERN.test(resolved)) {
    return null;
  }
  if (revision !== "HEAD" && resolved !== revision.toLowerCase()) {
    return null;
  }
  return resolved;
}

async function runGit(cwd, args, signal) {
  const result = await runCommand({
    executable: "git",
    args: ["-C", cwd, ...args],
    cwd,
    prompt: null,
    signal,
  });
  if (!result.ok) {
    throwIfAborted(signal);
    return diffFailure("diff_unavailable");
  }
  if (result.exitCode !== 0) {
    return diffFailure("diff_unavailable");
  }
  return result;
}

function schemaFor(role) {
  if (role === "planner") {
    return {
      type: "object",
      additionalProperties: false,
      required: ["role", "phase", "status", "prompt", "decision"],
      properties: {
        role: { type: "string", enum: ["planner"] },
        phase: { type: "string" },
        status: { type: "string", enum: ["ready", "decision_request"] },
        prompt: { type: ["string", "null"] },
        decision: {
          anyOf: [
            { type: "null" },
            {
              type: "object",
              additionalProperties: false,
              required: [
                "question",
                "options",
                "recommendation",
                "evidence",
                "independentWork",
              ],
              properties: {
                question: { type: "string" },
                options: {
                  type: "array",
                  items: { type: "string" },
                },
                recommendation: { type: "string" },
                evidence: { type: "string" },
                independentWork: { type: "string" },
              },
            },
          ],
        },
      },
    };
  }

  return {
    type: "object",
    additionalProperties: false,
    required: [
      "role",
      "phase",
      "baseSha",
      "candidateSha",
      "verdict",
      "findings",
      "fixPrompt",
      "reason",
    ],
    properties: {
      role: { type: "string", enum: ["reviewer"] },
      phase: { type: "string" },
      baseSha: { type: "string" },
      candidateSha: { type: "string" },
      verdict: {
        type: "string",
        enum: ["PASS", "CHANGES_REQUESTED", "BLOCKED"],
      },
      findings: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "location",
            "evidence",
            "impact",
            "regressionTest",
          ],
          properties: {
            location: { type: "string" },
            evidence: { type: "string" },
            impact: { type: "string" },
            regressionTest: { type: "string" },
          },
        },
      },
      fixPrompt: { type: ["string", "null"] },
      reason: { type: ["string", "null"] },
    },
  };
}

function parseStructuredOutput(stdout, request) {
  const events = parseJsonl(stdout);
  if (events === null) {
    return invalidOutput();
  }

  const classified = classifyEvents(events);
  if (classified !== null) {
    return { ok: false, failure: classified };
  }

  const text = completedAgentMessage(events);
  if (typeof text !== "string" || text.trim() === "") {
    return invalidOutput();
  }

  let output;
  try {
    output = JSON.parse(text);
  } catch {
    return invalidOutput();
  }

  if (!isPlainObject(output)) {
    return invalidOutput();
  }

  if (request.role === "planner") {
    return validatePlanner(output, request);
  }
  return validateReviewer(output, request);
}

function parseJsonl(stdout) {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    return null;
  }

  const events = [];
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (!isPlainObject(event) || typeof event.type !== "string") {
        return null;
      }
      events.push(event);
    } catch {
      return null;
    }
  }
  return events;
}

function classifyEvents(events) {
  let selected = null;
  for (const event of events) {
    if (event.type !== "error" && event.type !== "turn.failed") {
      continue;
    }
    const next = classifyFailure(readErrorCode(event), readRetryAt(event));
    if (selected === null || failureRank(next.kind) > failureRank(selected.kind)) {
      selected = next;
    }
  }
  return selected;
}

function classifyFailure(code, retryAt) {
  if (code !== null && QUOTA_CODES.has(code)) {
    return { kind: "quota_exhausted", retryAt, detail: code };
  }
  if (code !== null && RATE_LIMIT_CODES.has(code)) {
    return { kind: "rate_limited", retryAt, detail: code };
  }
  if (code !== null && NETWORK_CODES.has(code)) {
    return { kind: "network_error", retryAt, detail: code };
  }
  return { kind: "unknown_failure", retryAt: null, detail: "turn_failed" };
}

function failureRank(kind) {
  if (kind === "quota_exhausted") {
    return 3;
  }
  if (kind === "rate_limited") {
    return 2;
  }
  if (kind === "network_error") {
    return 1;
  }
  return 0;
}

function readErrorCode(event) {
  if (typeof event.code === "string" && event.code.trim() !== "") {
    return event.code;
  }
  if (isPlainObject(event.error) && typeof event.error.code === "string") {
    return event.error.code;
  }
  return null;
}

function readRetryAt(event) {
  const error = isPlainObject(event.error) ? event.error : null;
  const instants = [
    event.retryAt,
    event.reset_at,
    error?.retryAt,
    error?.reset_at,
  ];
  for (const value of instants) {
    const parsed = parseUtcInstant(value);
    if (parsed !== null) {
      return parsed;
    }
  }

  const seconds = [event.retry_after_seconds, error?.retry_after_seconds];
  for (const value of seconds) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return new Date(Date.now() + value * 1000).toISOString();
    }
  }

  return null;
}

function parseUtcInstant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) {
    return null;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return value;
}

function completedAgentMessage(events) {
  let failed = false;
  let messageAfterFailure = false;
  let lastMessage = null;
  let lastMessageCompleted = false;

  for (const event of events) {
    if (event.type === "error" || event.type === "turn.failed") {
      failed = true;
      lastMessageCompleted = false;
      continue;
    }
    if (
      event.type === "item.completed" &&
      isPlainObject(event.item) &&
      event.item.type === "agent_message" &&
      typeof event.item.text === "string"
    ) {
      lastMessage = event.item.text;
      lastMessageCompleted = false;
      if (failed) {
        messageAfterFailure = true;
      }
      continue;
    }
    if (event.type === "turn.completed" && lastMessage !== null) {
      lastMessageCompleted = true;
    }
  }

  if (!lastMessageCompleted || messageAfterFailure) {
    return null;
  }
  return lastMessage;
}

function validatePlanner(output, request) {
  if (
    !hasExactKeys(output, ["role", "phase", "status", "prompt", "decision"]) ||
    output.role !== "planner" ||
    output.phase !== request.phase
  ) {
    return output.role === "planner" && output.phase === request.phase
      ? invalidOutput()
      : mismatch();
  }

  const readyPrompt = isNonblankString(output.prompt);
  const decision = isDecision(output.decision);
  if (output.status === "ready") {
    if (!readyPrompt || output.decision !== null) {
      return invalidOutput();
    }
    return { ok: true, output };
  }
  if (output.status === "decision_request") {
    if (output.prompt !== null || !decision) {
      return invalidOutput();
    }
    return { ok: true, output };
  }
  return invalidOutput();
}

function isDecision(decision) {
  return (
    isPlainObject(decision) &&
    hasExactKeys(decision, [
      "question",
      "options",
      "recommendation",
      "evidence",
      "independentWork",
    ]) &&
    isNonblankString(decision.question) &&
    Array.isArray(decision.options) &&
    decision.options.length >= 2 &&
    decision.options.every((option) => isNonblankString(option)) &&
    isNonblankString(decision.recommendation) &&
    typeof decision.evidence === "string" &&
    typeof decision.independentWork === "string"
  );
}

function validateReviewer(output, request) {
  if (output.role !== "reviewer" || output.phase !== request.phase) {
    return mismatch();
  }

  if (
    isSha(output.baseSha) &&
    isSha(output.candidateSha) &&
    (output.baseSha.toLowerCase() !== request.baseSha ||
      output.candidateSha.toLowerCase() !== request.candidateSha)
  ) {
    return mismatch();
  }

  if (
    !hasExactKeys(output, [
      "role",
      "phase",
      "baseSha",
      "candidateSha",
      "verdict",
      "findings",
      "fixPrompt",
      "reason",
    ]) ||
    !isSha(output.baseSha) ||
    !isSha(output.candidateSha)
  ) {
    return invalidOutput();
  }

  const findings = output.findings;
  const findingsValid = Array.isArray(findings) && findings.every(isFinding);
  if (!findingsValid) {
    return invalidOutput();
  }

  if (output.verdict === "PASS") {
    if (findings.length !== 0 || output.fixPrompt !== null || output.reason !== null) {
      return invalidOutput();
    }
    return { ok: true, output };
  }

  if (output.verdict === "CHANGES_REQUESTED") {
    if (
      findings.length === 0 ||
      !isNonblankString(output.fixPrompt) ||
      output.reason !== null
    ) {
      return invalidOutput();
    }
    return { ok: true, output };
  }

  if (output.verdict === "BLOCKED") {
    if (
      !isNonblankString(output.reason) ||
      findings.length !== 0 ||
      output.fixPrompt !== null
    ) {
      return invalidOutput();
    }
    return { ok: true, output };
  }

  return invalidOutput();
}

function isSha(value) {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

function isNonblankString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function hasExactKeys(value, keys) {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function isFinding(finding) {
  return (
    isPlainObject(finding) &&
    hasExactKeys(finding, [
      "location",
      "evidence",
      "impact",
      "regressionTest",
    ]) &&
    isNonblankString(finding.location) &&
    isNonblankString(finding.evidence) &&
    isNonblankString(finding.impact) &&
    isNonblankString(finding.regressionTest)
  );
}

function invalidOutput() {
  return {
    ok: false,
    failure: {
      kind: "unknown_failure",
      retryAt: null,
      detail: "invalid_structured_output",
    },
  };
}

function mismatch() {
  return {
    ok: false,
    failure: {
      kind: "unknown_failure",
      retryAt: null,
      detail: "scope_mismatch",
    },
  };
}

function failureResult(request, failure) {
  return {
    ok: false,
    role: request.role,
    phase: request.phase,
    failure,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function throwIfAborted(signal) {
  if (signal.aborted) {
    throw signal.reason;
  }
}

async function runCodex(options) {
  const result = await runCommand(options);
  if (!result.ok) {
    return result;
  }
  if (result.exitCode !== 0) {
    const events = parseJsonl(result.stdout);
    const classified = events === null ? null : classifyEvents(events);
    return {
      ok: false,
      failure: classified ?? {
        kind: "unknown_failure",
        retryAt: null,
        detail: "nonzero_exit",
      },
    };
  }
  return result;
}

async function runCommand({ executable, args, cwd, prompt, signal }) {
  throwIfAborted(signal);

  const child = spawn(executable, args, {
    cwd,
    env: process.env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const stdout = collectBounded(child.stdout, OUTPUT_LIMIT_BYTES);
  const stderr = collectBounded(child.stderr, OUTPUT_LIMIT_BYTES);

  let spawnError = null;
  const closed = new Promise((resolve) => {
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code, exitSignal) => {
      resolve({ code, exitSignal });
    });
  });

  let stopping = false;
  const stopChild = () => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    stopping = true;
    try {
      child.kill("SIGTERM");
    } catch {
      // The process may already have exited.
    }
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may already have exited.
        }
      }
    }, STOP_GRACE_MS);
    killTimer.unref?.();
    closed.finally(() => {
      clearTimeout(killTimer);
    });
  };

  let stdinFailed = false;
  const onStdinError = () => {
    stdinFailed = true;
    if (!signal.aborted) {
      stopChild();
    }
  };
  child.stdin?.on("error", onStdinError);

  const onAbort = () => {
    stopChild();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const streamsDone = Promise.all([stdout.done, stderr.done]).then(
    () => true,
    () => {
      if (!signal.aborted) {
        stopChild();
      }
      return false;
    },
  );

  try {
    if (signal.aborted) {
      stopChild();
    } else if (prompt === null) {
      child.stdin?.end();
    } else {
      try {
        child.stdin.end(prompt, "utf8");
      } catch {
        stdinFailed = true;
        stopChild();
      }
    }

    const outcome = await closed;
    const streamsOk = await streamsDone;

    if (signal.aborted) {
      throw signal.reason;
    }

    if (spawnError) {
      return {
        ok: false,
        failure: {
          kind: "unknown_failure",
          retryAt: null,
          detail: "spawn_failed",
        },
      };
    }

    if (!streamsOk) {
      return {
        ok: false,
        failure: {
          kind: "unknown_failure",
          retryAt: null,
          detail: "stream_error",
        },
      };
    }

    if (stdinFailed) {
      return {
        ok: false,
        failure: {
          kind: "unknown_failure",
          retryAt: null,
          detail: "stdin_error",
        },
      };
    }

    if (stdout.overflow || stderr.overflow) {
      return {
        ok: false,
        failure: {
          kind: "unknown_failure",
          retryAt: null,
          detail: "output_limit",
        },
      };
    }

    if (outcome.exitSignal) {
      return {
        ok: false,
        failure: {
          kind: "unknown_failure",
          retryAt: null,
          detail: "abnormal_termination",
        },
      };
    }

    return {
      ok: true,
      stdout: stdout.text,
      exitCode: outcome.code,
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    child.stdin?.off("error", onStdinError);
    child.stdin?.removeAllListeners();
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
    child.removeAllListeners();
  }
}

export function collectBounded(stream, limit) {
  const chunks = [];
  let captured = 0;
  let total = 0;
  let overflow = false;

  if (stream === null) {
    return {
      done: Promise.reject(new Error("stream read failed")),
      get overflow() {
        return overflow;
      },
      get text() {
        return "";
      },
    };
  }

  const onData = (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (captured < limit) {
      const take = Math.min(buffer.length, limit - captured);
      chunks.push(buffer.subarray(0, take));
      captured += take;
    }
    if (total > limit) {
      overflow = true;
    }
  };

  stream.on("data", onData);

  const done = new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onClose);
      stream.off("error", onError);
    };

    const settle = (callback) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      callback();
    };

    let ended = false;

    const onEnd = () => {
      ended = true;
      settle(resolve);
    };
    const onClose = () => {
      if (ended || stream.readableEnded) {
        settle(resolve);
        return;
      }
      settle(() => {
        reject(new Error("stream closed before reading completed"));
      });
    };
    const onError = () => {
      settle(() => {
        reject(new Error("stream read failed"));
      });
    };

    stream.once("end", onEnd);
    stream.once("close", onClose);
    stream.once("error", onError);
  });

  return {
    done,
    get overflow() {
      return overflow;
    },
    get text() {
      return Buffer.concat(chunks, captured).toString("utf8");
    },
  };
}
