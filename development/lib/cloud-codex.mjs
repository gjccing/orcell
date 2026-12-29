import { unknownFailure } from "./process.mjs";
import { isCodexSessionId } from "./request.mjs";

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

export function buildCodexCloudArgs(request) {
  const args = ["exec", "--cloud", "--json", "--color", "never"];
  if (typeof request.model === "string" && request.model.trim() !== "") {
    args.push("--model", request.model);
  }
  if (request.sessionId !== undefined) {
    if (!isCodexSessionId(request.sessionId)) {
      return { ok: false, reason: "unsupported_resume" };
    }
    args.push("resume", request.sessionId, "-");
    return { ok: true, args };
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
  const code = event?.code ?? event?.error?.code ?? event?.failure?.code;
  if (
    code === "usage_limit_exceeded" ||
    code === "insufficient_quota" ||
    code === "quota_exhausted"
  ) {
    return {
      kind: "quota_exhausted",
      detail: code,
      retryAt: confirmedRetryAt(event),
    };
  }
  if (code === "rate_limit_exceeded") {
    return {
      kind: "rate_limited",
      detail: code,
      retryAt: confirmedRetryAt(event),
    };
  }
  return unknownFailure(typeof code === "string" ? code : "turn_failed").failure;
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
