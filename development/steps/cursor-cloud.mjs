import { writeFile } from "../lib/run-files.mjs";
import { join } from "node:path";
import { getSignal } from "orcell/runtime";
import {
  beginAuditSession,
  finalizeAuditSession,
} from "../lib/audit.mjs";
import {
  resumeCursorCloudAgent,
  resolveCursorCloudEnvironment,
  startCursorCloudAgent,
} from "../lib/cloud-cursor.mjs";
import { throwIfAborted, unknownFailure } from "../lib/process.mjs";
import { isPlainObject, readAgentRequest } from "../lib/request.mjs";
import { compileCallerSchema, validateAgainstSchema } from "../lib/schema.mjs";

export default async function cursorCloudAdapter(input) {
  const request = await readAgentRequest(input, "Cursor Cloud");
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

  const prompt = request.schema === undefined ? request.prompt : request.prompt + "\nReturn only JSON matching this schema:\n" + JSON.stringify(request.schema);
  const startedAt = new Date().toISOString();
  const audit = await beginAuditSession({
    enabled: request.audit?.enabled === true,
    directory: request.audit?.directory,
    invocationId: request.audit?.invocationId,
    maxBytes: request.audit?.maxBytes,
    provider: "cursor",
    model: request.model ?? null,
    workspace: request.cwd,
    prompt,
    outputSchema: request.schema ?? null,
    startedAt,
  });
  if (request.audit?.enabled === true && !audit.ok) {
    return unknownFailure("audit_write_failed");
  }

  const cloudRequest = {
    prompt,
    model: request.model,
    sessionId: request.sessionId,
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    environmentName: input.environmentName,
    repositoryUrl: input.repositoryUrl,
    startingRef: input.startingRef,
    pollMs: input.pollMs,
    onStarted: audit.enabled ? async receipt => {
      await writeFile(join(audit.session.recordDirectory, "cloud-task.json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
    } : undefined,
  };

  if (
    request.sessionId === undefined &&
    typeof input.environmentName === "string" &&
    input.environmentName.trim() !== ""
  ) {
    const resolved = await resolveCursorCloudEnvironment(cloudRequest, signal);
    if (!resolved.ok) {
      return finish(audit, unknownFailure(resolved.reason), startedAt);
    }
    if (input.repositoryUrl) {
      const canonical = url => typeof url === "string"
        ? url.trim().replace(/\/$/, "").replace(/\.git$/i, "").toLowerCase() : "";
      const primary = resolved.primaryRepository;
      if (!primary || canonical(primary) !== canonical(input.repositoryUrl)) {
        return finish(audit, unknownFailure("cursor_repository_mismatch"), startedAt);
      }
    }
  }

  let result;
  try {
    result =
      request.sessionId === undefined
        ? await startCursorCloudAgent(cloudRequest, signal)
        : await resumeCursorCloudAgent(cloudRequest, signal);
  } catch (error) {
    if (audit.enabled) await finalizeAuditSession(audit.session, { complete: false });
    if (signal.aborted) throw signal.reason;
    throw error;
  }

  if (!result.ok) {
    return finish(
      audit,
      {
        ok: false,
        failure: result.failure ?? unknownFailure(result.reason).failure,
        sessionId: result.sessionId ?? request.sessionId ?? null,
        runId: result.runId ?? null,
        candidateBranch: result.candidateBranch ?? null,
        usage: result.usage ?? null,
      },
      startedAt,
      result.raw,
    );
  }

  let output = result.text;
  if (compiled.validate !== null) {
    let parsed;
    try {
      parsed = JSON.parse(result.text);
    } catch {
      return finish(audit, unknownFailure("invalid_structured_output", result.sessionId), startedAt, result.raw);
    }
    const validated = validateAgainstSchema(compiled.validate, parsed);
    if (!validated.ok) {
      return finish(audit, unknownFailure(validated.detail, result.sessionId), startedAt, result.raw);
    }
    output = validated.output;
  }

  return finish(
    audit,
    {
      ok: true,
      text: result.text,
      output,
      sessionId: result.sessionId,
      runId: result.runId,
      candidateBranch: result.candidateBranch,
      usage: result.usage,
    },
    startedAt,
    result.raw,
  );
}

async function finish(audit, result, startedAt, raw = null) {
  if (audit.enabled === true) {
    const finalized = await finalizeAuditSession(audit.session, {
      sessionId: result.sessionId ?? null,
      response: typeof raw === "string" ? raw : JSON.stringify(raw ?? result),
      structuredOutput: result.ok ? result.output ?? null : null,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - Date.parse(startedAt),
      exitCode: result.ok ? 0 : 1,
      failure: result.ok ? null : result.failure ?? null,
      usage: result.usage ?? null,
      complete: true,
    });
    if (finalized.ok) {
      result.auditRef = finalized.auditRef;
    }
  }
  return result;
}

export function readCloudDeveloperInput(input) {
  if (!isPlainObject(input)) {
    throw new Error("Cursor Cloud adapter input must be an object");
  }
  return input;
}
