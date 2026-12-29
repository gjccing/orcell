import { getSignal } from "orcell/runtime";
import { persistAdapterAudit } from "../lib/audit.mjs";
import { collectBounded, runProcess, throwIfAborted, unknownFailure } from "../lib/process.mjs";
import {
  isCursorSessionId,
  isPlainObject,
  readAgentRequest,
  sessionIdsMatch,
} from "../lib/request.mjs";
import { compileCallerSchema, validateAgainstSchema } from "../lib/schema.mjs";

const DEFAULT_EXECUTABLE = "cursor-agent";

let executableForTests = null;

export function setCursorAdapterExecutableForTest(executable) {
  executableForTests = executable;
}

export { collectBounded };

export default async function cursorAdapter(input) {
  const request = await readAgentRequest(input, "Cursor");
  const signal = getSignal();
  throwIfAborted(signal);

  const compiled = compileCallerSchema(request.schema);
  if (!compiled.ok) {
    return unknownFailure(compiled.detail);
  }

  if (request.sessionId !== undefined && !isCursorSessionId(request.sessionId)) {
    return unknownFailure("unsupported_resume");
  }

  const prompt = buildCursorPrompt(request);
  const args = [
    "--print",
    "--output-format",
    "json",
    "--workspace",
    request.cwd,
  ];
  if (request.model !== undefined) {
    args.push("--model", request.model);
  }
  if (request.sessionId !== undefined) {
    args.push("--resume", request.sessionId);
  }

  const capture = {};
  const startedAt = new Date().toISOString();
  let processResult;
  try {
    processResult = await runProcess({
      executable: executableForTests ?? DEFAULT_EXECUTABLE,
      args,
      cwd: request.cwd,
      prompt,
      signal,
      outputLimit: request.audit?.maxBytes,
      capture,
    });
  } catch (error) {
    await persistAdapterAudit({
      audit: request.audit,
      provider: "cursor",
      model: request.model ?? null,
      sessionId: readCursorSessionId(capture.stdout),
      workspace: request.cwd,
      prompt,
      outputSchema: request.schema ?? null,
      stdout: capture.stdout ?? "",
      stderr: capture.stderr ?? "",
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: durationMs(capture),
      exitCode: capture.exitCode ?? null,
      failure: { kind: "cancelled", retryAt: null, detail: "cancelled" },
      usage: readCursorUsage(capture.stdout),
      truncated: capture.truncated === true,
      complete: false,
    });
    throw error;
  }

  const parsedJson = parseJsonObject(processResult.stdout ?? "");
  const sessionId = readCursorSessionId(processResult.stdout);
  const usage = readCursorUsage(processResult.stdout);
  const parsed = processResult.ok
    ? parseCursorOutput(processResult, compiled.validate, request.sessionId)
    : {
        ...unknownFailure(processResult.failure?.detail ?? "unknown_failure", sessionId),
      };

  const audit = await persistAdapterAudit({
    audit: request.audit,
    provider: "cursor",
    model: request.model ?? null,
    sessionId: parsed.sessionId ?? sessionId,
    workspace: request.cwd,
    prompt,
    outputSchema: request.schema ?? null,
    stdout: processResult.stdout ?? "",
    stderr: processResult.stderr ?? "",
    response: parsedJson,
    structuredOutput: parsed.ok ? parsed.output : null,
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: durationMs(processResult),
    exitCode: processResult.exitCode ?? null,
    failure: parsed.ok ? null : parsed.failure,
    usage,
    truncated: processResult.truncated === true,
    complete: processResult.truncated !== true,
  });

  return attachAudit(parsed, request.audit, audit);
}

function buildCursorPrompt(request) {
  if (request.schema === undefined) {
    return request.prompt;
  }
  return [
    request.prompt,
    "Return only JSON that matches this JSON Schema.",
    "----- BEGIN OUTPUT SCHEMA -----",
    JSON.stringify(request.schema),
    "----- END OUTPUT SCHEMA -----",
  ].join("\n");
}

function parseCursorOutput(processResult, validate, requestedSessionId) {
  const parsedJson = parseJsonObject(processResult.stdout);
  const rawSessionId =
    parsedJson !== null && typeof parsedJson.session_id === "string"
      ? parsedJson.session_id
      : null;
  const sessionId = isCursorSessionId(rawSessionId) ? rawSessionId : null;

  if (processResult.exitCode !== 0) {
    return unknownFailure("nonzero_exit", sessionId);
  }

  if (
    parsedJson === null ||
    parsedJson.type !== "result" ||
    parsedJson.subtype !== "success" ||
    parsedJson.is_error !== false ||
    typeof parsedJson.result !== "string" ||
    (rawSessionId !== null && sessionId === null)
  ) {
    return unknownFailure("invalid_structured_output", sessionId);
  }

  if (
    requestedSessionId !== undefined &&
    !sessionIdsMatch(sessionId, requestedSessionId, { ignoreCase: true })
  ) {
    return unknownFailure("session_mismatch", sessionId);
  }

  const text = parsedJson.result;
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

function readCursorSessionId(stdout) {
  const parsedJson = parseJsonObject(stdout ?? "");
  const rawSessionId =
    parsedJson !== null && typeof parsedJson.session_id === "string"
      ? parsedJson.session_id
      : null;
  return isCursorSessionId(rawSessionId) ? rawSessionId : null;
}

function readCursorUsage(stdout) {
  const parsedJson = parseJsonObject(stdout ?? "");
  if (parsedJson === null || !isPlainObject(parsedJson.usage)) {
    return null;
  }
  return parsedJson.usage;
}

function parseJsonObject(stdout) {
  try {
    const value = JSON.parse(stdout);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

function attachAudit(result, audit, written) {
  if (audit?.enabled !== true) {
    return result;
  }
  if (!written.ok) {
    return {
      ...unknownFailure("audit_write_failed", result.sessionId ?? null),
      auditRef: written.auditRef,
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
