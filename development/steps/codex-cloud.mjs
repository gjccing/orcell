import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getSignal } from "orcell/runtime";
import {
  beginAuditSession,
  appendAuditStdout,
  appendAuditStderr,
  finalizeAuditSession,
} from "../lib/audit.mjs";
import {
  buildCodexCloudArgs,
  codexCloudExecutable,
  confirmCodexCloudInterface,
  parseCodexCloudJsonl,
} from "../lib/cloud-codex.mjs";
import { runProcess, throwIfAborted, unknownFailure } from "../lib/process.mjs";
import { readAgentRequest } from "../lib/request.mjs";
import { compileCallerSchema, validateAgainstSchema } from "../lib/schema.mjs";

export default async function codexCloudAdapter(input) {
  const request = await readAgentRequest(input, "Codex Cloud");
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

  const executable = input.executable ?? codexCloudExecutable();
  const confirmed = await confirmCodexCloudInterface(async () => {
    const help = await runProcess({
      executable,
      args: ["exec", "--help"],
      cwd: request.cwd,
      prompt: null,
      signal,
      managed: true,
    });
    return `${help.stdout ?? ""}\n${help.stderr ?? ""}`;
  });
  if ((!confirmed.ok || (request.sessionId !== undefined && !confirmed.confirmed.resume) ||
      (request.sessionId === undefined && !confirmed.confirmed.environmentId)) && input.fixture !== true) {
    return unknownFailure("cloud_interface_unconfirmed");
  }
  if (
    request.sessionId === undefined &&
    (typeof input.environmentId !== "string" || input.environmentId.trim() === "" ||
      input.environmentName === input.environmentId)
  ) {
    return unknownFailure("environment_id_required");
  }

  const built = buildCodexCloudArgs({
    model: request.model,
    sessionId: request.sessionId,
    environmentId: input.environmentId,
  });
  if (!built.ok) {
    return unknownFailure(built.reason);
  }

  const prompt = request.schema === undefined ? request.prompt : request.prompt + "\nReturn only JSON matching this schema:\n" + JSON.stringify(request.schema);
  const startedAt = new Date().toISOString();
  const audit = await beginAuditSession({
    enabled: request.audit?.enabled === true,
    directory: request.audit?.directory,
    invocationId: request.audit?.invocationId,
    maxBytes: request.audit?.maxBytes,
    provider: "codex",
    model: request.model ?? null,
    workspace: request.cwd,
    prompt,
    outputSchema: request.schema ?? null,
    startedAt,
  });
  if (request.audit?.enabled === true && !audit.ok) {
    return unknownFailure("audit_write_failed");
  }

  let processResult;
  try {
    processResult = await runProcess({
      executable,
      args: built.args,
      cwd: request.cwd,
      prompt,
      signal,
      managed: true,
      onStdout: audit.enabled ? chunk => appendAuditStdout(audit.session, chunk) : null,
      onStderr: audit.enabled ? chunk => appendAuditStderr(audit.session, chunk) : null,
    });
  } catch (error) {
    if (audit.enabled) await finalizeAuditSession(audit.session, { complete: false });
    if (signal.aborted) throw signal.reason;
    throw error;
  }

  const parsed = parseCodexCloudJsonl(processResult.stdout);
  if (!processResult.ok || processResult.truncated || processResult.exitCode !== 0 || !parsed.ok) {
    return finish(
      audit,
      {
        ok: false,
        failure: parsed.failure ?? processResult.failure ?? unknownFailure(
          processResult.exitCode !== 0 ? cloudExitDetail(processResult.stderr) : parsed.detail,
        ).failure,
        sessionId: parsed.sessionId ?? request.sessionId ?? null,
        usage: parsed.usage ?? null,
      },
      startedAt,
      processResult.stdout,
    );
  }
  if (
    request.sessionId !== undefined &&
    parsed.sessionId !== null &&
    parsed.sessionId !== request.sessionId
  ) {
    return finish(
      audit,
      unknownFailure("session_mismatch", parsed.sessionId),
      startedAt,
      processResult.stdout,
    );
  }

  let output = parsed.text;
  if (compiled.validate !== null) {
    let json;
    try {
      json = JSON.parse(parsed.text);
    } catch {
      return finish(
        audit,
        unknownFailure("invalid_structured_output", parsed.sessionId),
        startedAt,
        processResult.stdout,
      );
    }
    const validated = validateAgainstSchema(compiled.validate, json);
    if (!validated.ok) {
      return finish(
        audit,
        unknownFailure(validated.detail, parsed.sessionId),
        startedAt,
        processResult.stdout,
      );
    }
    output = validated.output;
  }

  return finish(
    audit,
    {
      ok: true,
      text: parsed.text,
      output,
      sessionId: parsed.sessionId,
      candidateBranch: input.fixture === true ? await readCodexCandidateBranch(input) : (typeof output?.candidateBranch === "string" ? output.candidateBranch : null),
      usage: parsed.usage,
    },
    startedAt,
    processResult.stdout,
  );
}

// Keep arbitrary stderr in the audit log, out of status and Discord messages.
function cloudExitDetail(stderr) {
  return stderr?.includes("Cloud resume uses the thread's saved environment and model")
    ? "cloud_resume_model_or_environment_override"
    : "nonzero_exit";
}

async function finish(audit, result, startedAt, raw) {
  if (audit.enabled === true) {
    const finalized = await finalizeAuditSession(audit.session, {
      sessionId: result.sessionId ?? null,
      response: raw ?? null,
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

async function readCodexCandidateBranch(input) {
  // Local fixture marker is not evidence of a live cloud branch.
  if (input.fixture !== true) return null;
  if (typeof input.candidateBranch === "string" && input.candidateBranch.trim() !== "") {
    return input.candidateBranch;
  }
  if (
    typeof process.env.ORCELL_CODEX_CLOUD_CANDIDATE_BRANCH === "string" &&
    process.env.ORCELL_CODEX_CLOUD_CANDIDATE_BRANCH.trim() !== ""
  ) {
    return process.env.ORCELL_CODEX_CLOUD_CANDIDATE_BRANCH;
  }
  try {
    const text = await readFile(join(input.cwd, ".workflow", "codex-candidate-branch"), "utf8");
    const branch = text.trim();
    return branch === "" ? null : branch;
  } catch {
    return null;
  }
}
