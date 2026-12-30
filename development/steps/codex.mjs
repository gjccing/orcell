import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSignal } from "orcell/runtime";
import {
  appendAuditStderr,
  appendAuditStdout,
  beginAuditSession,
  finalizeAuditSession,
} from "../lib/audit.mjs";
import { collectBounded, runProcess, throwIfAborted, unknownFailure } from "../lib/process.mjs";
import { classifyProviderEvents } from "../lib/provider-failure.mjs";
import {
  isCodexSessionId,
  isPlainObject,
  readAgentRequest,
  sessionIdsMatch,
} from "../lib/request.mjs";
import { compileCallerSchema, validateAgainstSchema } from "../lib/schema.mjs";

const DEFAULT_EXECUTABLE = "codex";

let executableForTests = null;

export function setCodexAdapterExecutableForTest(executable) {
  executableForTests = executable;
}

export { collectBounded };

export default async function codexAdapter(input) {
  const request = await readAgentRequest(input, "Codex");
  let signal;
  try {
    signal = getSignal();
  } catch {
    signal = new AbortController().signal;
  }
  throwIfAborted(signal);

  const compiled = compileCallerSchema(request.schema);
  if (!compiled.ok) {
    return unknownFailure(compiled.detail);
  }

  if (request.sessionId !== undefined && !isCodexSessionId(request.sessionId)) {
    return unknownFailure("unsupported_resume");
  }

  let schemaDirectory = null;
  const capture = {};
  const startedAt = new Date().toISOString();
  const audit = await beginAuditSession({
    enabled: request.audit?.enabled === true,
    directory: request.audit?.directory,
    invocationId: request.audit?.invocationId,
    maxBytes: request.audit?.maxBytes,
    provider: "codex",
    model: request.model ?? null,
    workspace: request.cwd,
    prompt: request.prompt,
    outputSchema: request.schema ?? null,
    startedAt,
  });
  if (request.audit?.enabled === true && !audit.ok) {
    return unknownFailure("audit_write_failed");
  }
  try {
    const args = [
      "exec",
      "--sandbox",
      "read-only",
      "-c",
      "approval_policy=never",
      "--json",
      "--color",
      "never",
      "-C",
      request.cwd,
    ];

    if (compiled.validate !== null) {
      schemaDirectory = await mkdtemp(join(tmpdir(), "orcell-codex-schema-"));
      const schemaPath = join(schemaDirectory, "output-schema.json");
      await writeFile(schemaPath, JSON.stringify(request.schema, null, 2));
      args.push("--output-schema", schemaPath);
    }
    if (request.model !== undefined) {
      args.push("-m", request.model);
    }
    if (request.sessionId !== undefined) {
      args.push("resume", request.sessionId, "-");
    } else {
      args.push("-");
    }

    let processResult;
    try {
      processResult = await runProcess({
        executable: executableForTests ?? DEFAULT_EXECUTABLE,
        args,
        cwd: request.cwd,
        prompt: request.prompt,
        signal,
        outputLimit: request.audit?.maxBytes,
        capture,
        onStdout:
          audit.session === null
            ? null
            : (chunk) => appendAuditStdout(audit.session, chunk),
        onStderr:
          audit.session === null
            ? null
            : (chunk) => appendAuditStderr(audit.session, chunk),
      });
    } catch (error) {
      await finalizeAuditSession(audit.session, {
        sessionId: readConfirmedSessionId(capture.stdout),
        endedAt: new Date().toISOString(),
        durationMs: durationMs(capture),
        exitCode: capture.exitCode ?? null,
        failure: { kind: "cancelled", retryAt: null, detail: "cancelled" },
        usage: readCodexUsage(capture.stdout),
        complete: false,
      });
      throw error;
    }

    const sessionId = readConfirmedSessionId(processResult.stdout);
    const parsed = processResult.ok
      ? parseCodexOutput(processResult, compiled.validate, request.sessionId)
      : classifyProcessFailure(processResult, sessionId);
    const written = await finalizeAuditSession(audit.session, {
      sessionId: parsed.sessionId ?? sessionId,
      response: parseJsonl(processResult.stdout ?? ""),
      structuredOutput: parsed.ok ? parsed.output : null,
      endedAt: new Date().toISOString(),
      durationMs: durationMs(processResult),
      exitCode: processResult.exitCode ?? null,
      failure: parsed.ok ? null : parsed.failure,
      usage: readCodexUsage(processResult.stdout),
      complete:
        processResult.truncated !== true &&
        audit.session?.writeFailed !== true,
    });
    return attachAudit(parsed, request.audit, written);
  } finally {
    if (schemaDirectory !== null) {
      await rm(schemaDirectory, { recursive: true, force: true });
    }
  }
}

function classifyProcessFailure(processResult, sessionId) {
  const events = parseJsonl(processResult.stdout ?? "");
  if (events !== null) {
    const classified = classifyProviderEvents(events);
    if (classified !== null) {
      return { ok: false, failure: classified, sessionId };
    }
  }
  return unknownFailure(
    processResult.failure?.detail ?? "unknown_failure",
    sessionId,
  );
}

function parseCodexOutput(processResult, validate, requestedSessionId) {
  const events = parseJsonl(processResult.stdout);
  const sessionId = events === null ? readConfirmedSessionId(processResult.stdout) : readSessionId(events);

  if (processResult.exitCode !== 0) {
    const classified = events === null ? null : classifyProviderEvents(events);
    return {
      ...(classified === null
        ? unknownFailure("nonzero_exit", sessionId)
        : { ok: false, failure: classified, sessionId }),
    };
  }

  if (events === null) {
    return unknownFailure("invalid_structured_output", sessionId);
  }

  const classified = classifyProviderEvents(events);
  if (classified !== null) {
    return { ok: false, failure: classified, sessionId };
  }

  const text = completedAgentMessage(events);
  if (typeof text !== "string" || text.trim() === "") {
    return unknownFailure("invalid_structured_output", sessionId);
  }

  if (
    requestedSessionId !== undefined &&
    !sessionIdsMatch(sessionId, requestedSessionId)
  ) {
    return unknownFailure("session_mismatch", sessionId);
  }

  if (validate === null) {
    return {
      ok: true,
      text,
      output: text,
      sessionId,
    };
  }

  let output;
  try {
    output = JSON.parse(text);
  } catch {
    return unknownFailure("invalid_structured_output", sessionId);
  }

  const checked = validateAgainstSchema(validate, output);
  if (!checked.ok) {
    return unknownFailure(checked.detail, sessionId);
  }

  return {
    ok: true,
    text,
    output: checked.output,
    sessionId,
  };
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

function readSessionId(events) {
  for (const event of events) {
    if (
      event.type === "thread.started" &&
      isCodexSessionId(event.thread_id)
    ) {
      return event.thread_id;
    }
  }
  return null;
}

function readConfirmedSessionId(stdout) {
  if (typeof stdout !== "string" || stdout.trim() === "") {
    return null;
  }
  const events = parseJsonl(stdout);
  if (events !== null) {
    return readSessionId(events);
  }
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    try {
      const event = JSON.parse(line);
      if (
        isPlainObject(event) &&
        event.type === "thread.started" &&
        isCodexSessionId(event.thread_id)
      ) {
        return event.thread_id;
      }
    } catch {
      // Keep scanning later complete lines.
    }
  }
  return null;
}

function readCodexUsage(stdout) {
  const events = parseJsonl(stdout ?? "");
  if (events === null) {
    return null;
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type === "turn.completed" && isPlainObject(event.usage)) {
      return event.usage;
    }
  }
  return null;
}

function completedAgentMessage(events) {
  let state = "idle";
  let lastTurnMessage = null;
  let completedMessage = null;

  for (const event of events) {
    if (event.type === "turn.started") {
      if (state === "in_turn") {
        return null;
      }
      state = "in_turn";
      lastTurnMessage = null;
      continue;
    }
    if (event.type === "error" || event.type === "turn.failed") {
      return null;
    }
    if (
      event.type === "item.completed" &&
      isPlainObject(event.item) &&
      event.item.type === "agent_message" &&
      typeof event.item.text === "string"
    ) {
      if (state !== "in_turn") {
        return null;
      }
      lastTurnMessage = event.item.text;
      continue;
    }
    if (event.type === "turn.completed") {
      if (state !== "in_turn" || lastTurnMessage === null) {
        return null;
      }
      state = "completed";
      completedMessage = lastTurnMessage;
    }
  }

  if (state !== "completed" || completedMessage === null) {
    return null;
  }
  return completedMessage;
}

function attachAudit(result, audit, written) {
  if (audit?.enabled !== true) {
    return result;
  }
  if (!written.ok) {
    return {
      ...unknownFailure("audit_write_failed", result.sessionId ?? null),
      auditRef: written.auditRef ?? null,
    };
  }
  return {
    ...result,
    auditRef: written.auditRef,
  };
}

function durationMs(result) {
  if (
    Number.isFinite(result?.startedAt) &&
    Number.isFinite(result?.endedAt) &&
    result.endedAt >= result.startedAt
  ) {
    return result.endedAt - result.startedAt;
  }
  return null;
}
