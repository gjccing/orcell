import { classifyProviderFailure } from "./provider-failure.mjs";
import { isCodexSessionId } from "./request.mjs";
import { runProcess } from "./process.mjs";

let executableForTests = null;
let helpTextForTests = null;

export function setCodexCloudExecutableForTest(executable) {
  executableForTests = executable;
}

export function setCodexCloudHelpForTest(helpText) {
  helpTextForTests = helpText;
}

export function codexCloudExecutable() {
  return executableForTests ?? "codex";
}

export async function confirmCodexCloudInterface(runHelp) {
  const help = helpTextForTests ?? (await runHelp());
  if (typeof help !== "string" || help.trim() === "") {
    return {
      ok: false,
      reason: "cloud_interface_unconfirmed",
      confirmed: {
        start: false,
        resume: false,
        json: false,
        environmentId: false,
        cancel: false,
      },
    };
  }
  const confirmed = {
    start: /\B--cloud\b/.test(help) || help.includes("--cloud"),
    resume: help.includes("resume"),
    json: help.includes("--json"),
    environmentId: help.includes("--env"),
    cancel: false,
  };
  if (!confirmed.start || !confirmed.json) {
    return { ok: false, reason: "cloud_interface_unconfirmed", confirmed };
  }
  return { ok: true, confirmed };
}

// Validate local CLI capabilities without creating a cloud thread or spending an agent invocation.
export async function preflightCodexCloud({ cwd, environmentId, executable, environmentName }, signal) {
  if (typeof environmentId !== "string" || environmentId.trim() === "" ||
      environmentId.trim() === environmentName || environmentId.startsWith("-")) {
    return { ok: false, reason: "environment_id_required" };
  }
  const confirmed = await confirmCodexCloudInterface(async () => {
    const help = await runProcess({
      executable: executable ?? codexCloudExecutable(),
      args: ["exec", "--help"], cwd, prompt: null, signal, managed: true,
    });
    return help.ok && help.exitCode === 0 ? `${help.stdout ?? ""}\n${help.stderr ?? ""}` : "";
  });
  if (!confirmed.ok || !confirmed.confirmed.environmentId || !confirmed.confirmed.resume) {
    return { ok: false, reason: "cloud_interface_unconfirmed" };
  }
  return { ok: true };
}

export function buildCodexCloudArgs(request) {
  const args = ["exec", "--cloud", "--json", "--color", "never"];
  if (request.sessionId !== undefined) {
    if (!isCodexSessionId(request.sessionId)) {
      return { ok: false, reason: "unsupported_resume" };
    }
    args.push("resume", request.sessionId, "-");
    return { ok: true, args };
  }
  if (typeof request.model === "string" && request.model.trim() !== "") {
    args.push("--model", request.model);
  }
  if (typeof request.environmentId === "string" && request.environmentId.trim() !== "") {
    args.push("--env", request.environmentId);
  }
  args.push("-");
  return { ok: true, args };
}

export function parseCodexCloudJsonl(stdout) {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  let sessionId = null;
  let text = "";
  let completed = false;
  let failed = null;
  let usage = {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    cost: null,
  };
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return { ok: false, detail: "invalid_jsonl" };
    }
    if (event?.type === "thread.started" && typeof event.thread_id === "string") {
      sessionId = event.thread_id;
    }
    if (event?.type === "item.completed" && event.item?.type === "agent_message") {
      if (typeof event.item.text === "string") {
        text = event.item.text;
      }
    }
    if (event?.type === "turn.completed") {
      completed = true;
      if (event.usage && typeof event.usage === "object") {
        usage = {
          inputTokens: numberOrNull(event.usage.input_tokens),
          outputTokens: numberOrNull(event.usage.output_tokens),
          totalTokens: numberOrNull(
            (event.usage.input_tokens ?? 0) + (event.usage.output_tokens ?? 0) || null,
          ),
          cost: null,
        };
      }
    }
    if (event?.type === "turn.failed" || event?.type === "error") {
      failed = event;
    }
  }
  if (failed !== null) {
    return {
      ok: false,
      detail: "turn_failed",
      sessionId,
      failure: classifyCodexCloudFailure(failed),
    };
  }
  if (!completed || text === "") {
    return { ok: false, detail: "incomplete_turn", sessionId };
  }
  return { ok: true, sessionId, text, usage };
}

function classifyCodexCloudFailure(event) {
  return classifyProviderFailure({
    code: event?.code ?? event?.error?.code ?? event?.failure?.code ?? null,
    retryAt: confirmedRetryAt(event),
    message: event?.message ?? event?.error?.message ?? event?.failure?.message ?? null,
  });
}

function confirmedRetryAt(event) {
  const value =
    event?.retryAt ??
    event?.reset_at ??
    event?.error?.retryAt ??
    event?.error?.reset_at ??
    event?.failure?.retryAt;
  return typeof value === "string" ? value : null;
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// Keep arbitrary stderr in the audit log, out of status and Discord messages.
export function cloudExitDetail(stderr) {
  return stderr?.includes("Cloud resume uses the thread's saved environment and model")
    ? "cloud_resume_model_or_environment_override"
    : "nonzero_exit";
}

// Older adapters reported an empty turn even for a CLI argument rejection.
// Only the original, verified stderr can disambiguate those records.
export function controllerRepairReason(record) {
  if (record?.provider !== "codex" || record.failure?.kind !== "unknown_failure") return null;
  const reason = cloudExitDetail(record.stderr);
  if (reason === "nonzero_exit" || record.stdout?.trim()) return null;
  return [reason, "incomplete_turn"].includes(record.failure.detail) ? reason : null;
}
