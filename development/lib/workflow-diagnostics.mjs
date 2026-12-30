import { isCursorCloudAgentId, isCursorSessionId as isUuid } from "./request.mjs";
import { boundProviderMessage } from "./provider-failure.mjs";
import { describeRunFile } from "./run-files.mjs";
import { redactLogValue, writeDevelopmentLog } from "./run-log.mjs";

// Keep diagnostic fields bounded. Provider output, prompts, settings and credentials
// belong outside the shareable stage summary.
const hints = {
  remote_unavailable: "Check origin access and the remote branch.",
  branch_mismatch: "Check the current Git branch against workflow settings.",
  initial_baseline_mismatch: "Compare git status and HEAD with the remote branch.",
  unfinished_intent: "Reconcile the pending action before retrying. Keep the checkpoint.",
  plan_changed: "Restore the original plan for this run.",
  protected_path_changed: "Candidate edits the protected development controller, root instructions or plan. Stop and reconcile before running it.",
  candidate_scope_unconfirmed: "Cannot confirm the protected candidate paths; inspect the exact Git commits.",
  diff_truncated: "The complete review diff exceeds the capture limit. Split the phase or obtain owner review; no partial review was accepted.",
  cursor_repository_mismatch: "Check the primary repository of the named Cursor environment.",
  environment_unconfirmed: "Check Cursor environment visibility and name.",
  environment_id_required: "Set ORCELL_CODEX_ENVIRONMENT_ID to the published Codex Cloud environment ID.",
  cloud_interface_unconfirmed: "Update Codex CLI; codex exec --help must advertise --cloud, --env, --json and resume.",
  budget_exhausted: "Review usage before authorizing more calls.",
  retry_limit: "Inspect the last action and attempt limit before retrying.",
  pending_decision: "Check Discord for the matching decision ID.",
  quota_exhausted: "Wait until the provider usage limit resets, then restart the same command.",
  rate_limited: "Wait until the provider rate limit resets, then restart the same command.",
  provider_error: "Read the provider message and correct that failure before retrying.",
};

function code(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) ? value : undefined;
}

// Extract only recognizable locations and codes from the local verifier's output.
// Raw lines can contain test data, credentials or user code.
function checkDiagnostics(excerpt) {
  if (typeof excerpt !== "string") return undefined;
  const matches = excerpt.match(/\b(?:TS\d{4,5}|ERR_[A-Z0-9_]{2,64}|EACCES|ENOENT|ENOTFOUND|ECONNREFUSED)\b|[\w.-]{1,96}\.(?:[cm]?[jt]sx?)(?::\d+:\d+|\(\d+,\d+\))/g);
  return matches ? [...new Set(matches)].slice(0, 12) : undefined;
}

function emit(stage, status, input, result, error, elapsedMs) {
  try {
    const state = result?.context?.state ?? result?.state ?? input?.state;
    const action = state?.pendingAction ?? state?.history?.findLast(item => item.actionId);
    const failureKind = code(result?.failure?.kind);
    const reason = (failureKind !== undefined && failureKind !== "unknown_failure" ? failureKind : undefined)
      ?? code(result?.reason)
      ?? (code(result?.failure?.detail) !== "turn_failed" ? code(result?.failure?.detail) : undefined)
      ?? failureKind
      ?? code(error?.code);
    const check = result?.results?.find(item => item.status !== "passed");
    const settings = input?.handle?.settings ?? input?.settings;
    const provider = { planner: settings?.plannerProvider, developer: settings?.developerProvider,
      fix: settings?.developerProvider, review: settings?.reviewerProvider }[stage];
    const detail = result?.failure?.detail ?? result?.detail;
    const message = boundProviderMessage(redactLogValue(
      result?.failure?.message ?? result?.message ?? null,
    ));
    const frame = typeof error?.stack === "string"
      ? error.stack.split("\n").slice(1).find(line => /\.m?js:\d+:\d+/.test(line)) : undefined;
    const record = {
      time: new Date().toISOString(), stage, status, elapsedMs,
      runId: code(state?.runId ?? input?.handle?.runId ?? input?.runId),
      planId: code(state?.planId), phase: code(input?.state?.currentPhase ?? state?.currentPhase),
      checkpoint: code(state?.currentStage), lastActionId: code(action?.actionId),
      candidate: code(state?.candidateSha), remaining: state?.budget?.remaining,
      reason, hint: Object.hasOwn(hints, reason) ? hints[reason] : undefined,
      configuredProvider: code(provider),
      message: typeof message === "string" ? message : undefined,
      detail: /^(http_[0-9]{3}|cursor_repository_mismatch|missing_credentials|environment_unconfirmed|invalid_session|unknown_run_status|cloud_interface_unconfirmed|environment_id_required|evidence_missing|usage_limit_exceeded|turn_failed|provider_message)$/.test(detail) ? detail : undefined,
      check: ["pnpm install --frozen-lockfile", "pnpm run typecheck", "pnpm run build", "pnpm test"].includes(check?.command) ? check.command : undefined,
      providerFailure: code(result?.failure?.kind), verdict: code(result?.verdict),
      score: result?.quality?.score, repairs: result?.quality?.repairs, totalTokens: result?.quality?.totalTokens,
      retryAt: result?.resumeAt ?? result?.failure?.retryAt ?? input?.retryAt ?? undefined,
      diagnostics: check ? checkDiagnostics(result?.summary?.excerpt) : undefined,
      exitCode: check?.exitCode, stderrRef: describeRunFile(check?.stderrRef), stdoutRef: describeRunFile(check?.stdoutRef),
      errorType: code(error?.name), location: frame?.match(/[\w.-]+\.m?js:\d+:\d+/)?.[0],
    };
    console.error("[orcell-development] " + JSON.stringify(record));
    writeDevelopmentLog({
      type: "development.stage",
      ...record,
      ok: result?.ok,
      summary: result?.summary ?? undefined,
      candidateBranch: result?.candidateBranch ?? undefined,
      candidateSha: result?.candidateSha ?? state?.candidateSha ?? undefined,
    });
  } catch {
    // A diagnostic must never replace the operation's result or exception.
  }
}

export async function diagnose(stage, input, operation) {
  const started = Date.now();
  emit(stage, "started", input);
  try {
    const result = await operation();
    const status = result?.ok === false ? "stopped" : "completed";
    emit(stage, status, input, result, undefined, Date.now() - started);
    return result;
  } catch (error) {
    emit(stage, "threw", input, undefined, error, Date.now() - started);
    throw error;
  }
}

export function reportConversation(role, provider, cloud, sessionId) {
  try {
    if (cloud && provider === "cursor" && isCursorCloudAgentId(sessionId)) {
      const deepLink = `cursor://anysphere.cursor-deeplink/background-agent?bcId=${sessionId}`;
      const web = `https://cursor.com/agents/${sessionId}`;
      console.error(`[Orcell/${role}] ${deepLink}`);
      console.error(`[Orcell/${role}] ${web}`);
      writeDevelopmentLog({ type: "development.conversation", role, provider, sessionId, links: [deepLink, web] });
    } else if (cloud && provider === "codex" && isUuid(sessionId)) {
      const command = `codex resume --cloud ${sessionId}`;
      console.error(`[Orcell/${role}] ${command}`);
      writeDevelopmentLog({ type: "development.conversation", role, provider, cloud: true, sessionId, resumeCommand: command });
    } else if (!cloud && provider === "codex" && isUuid(sessionId)) {
      const link = `codex://threads/${sessionId}`;
      console.error(`[Orcell/${role}] ${link}`);
      writeDevelopmentLog({ type: "development.conversation", role, provider, sessionId, links: [link] });
    }
  } catch {
    // The invocation has already been checkpointed. Logging must not trigger a retry.
  }
}
