import { retryAtFromSeconds, parseUtcInstant } from "./recovery.mjs";
import { unknownFailure } from "./process.mjs";
import { classifyProviderFailure } from "./provider-failure.mjs";
import {
  isCursorCloudAgentId,
  isCursorCloudRunId,
  isPlainObject,
} from "./request.mjs";

const DEFAULT_BASE = "https://api.cursor.com";
const TERMINAL = new Set(["FINISHED", "ERROR", "CANCELLED", "EXPIRED"]);
const ACTIVE = new Set(["CREATING", "RUNNING", "WAITING_FOR_BACKGROUND_WORK"]);

let transportForTests = null;

export function setCursorCloudTransportForTest(transport) {
  transportForTests = transport;
}

export function cursorCloudAgentId(value) {
  return isCursorCloudAgentId(value);
}

export async function resolveCursorCloudEnvironment(request, signal) {
  const listed = await cursorRequest(
    request,
    "GET",
    `/v1/environments?named=true&query=${encodeURIComponent(request.environmentName ?? "")}`,
    null,
    signal,
  );
  if (!listed.ok) {
    return listed;
  }
  const items = Array.isArray(listed.body?.items) ? listed.body.items : [];
  const name = request.environmentName;
  const matches = items.filter((item) => item?.name === name);
  if (matches.length === 0) {
    return { ok: false, reason: "environment_unconfirmed", failure: unknownFailure("environment_unconfirmed").failure };
  }
  if (matches.length > 1) {
    return { ok: false, reason: "environment_ambiguous", failure: unknownFailure("environment_ambiguous").failure };
  }
  const environment = matches[0];
  if (typeof environment.id !== "string" || environment.id.trim() === "") {
    return { ok: false, reason: "environment_unconfirmed", failure: unknownFailure("environment_unconfirmed").failure };
  }
  return {
    ok: true,
    environmentId: environment.id,
    environmentName: environment.name,
    primaryRepository: environment.repoFile?.url ?? environment.repos?.[0]?.url,
    repos: Array.isArray(environment.repos) ? environment.repos : [],
  };
}

export async function startCursorCloudAgent(request, signal) {
  const body = {
    prompt: { text: request.prompt },
    autoCreatePR: false,
    workOnCurrentBranch: false,
  };
  if (typeof request.model === "string" && request.model.trim() !== "") {
    body.model = { id: request.model };
  }
  if (typeof request.environmentName === "string" && request.environmentName.trim() !== "") {
    body.env = { type: "cloud", name: request.environmentName };
  } else if (typeof request.repositoryUrl === "string") {
    body.repos = [
      {
        url: request.repositoryUrl,
        startingRef: request.startingRef,
      },
    ];
  }
  const created = await cursorRequest(request, "POST", "/v1/agents", body, signal);
  if (!created.ok) {
    return created;
  }
  const agentId = created.body?.agent?.id;
  const runId = created.body?.run?.id ?? created.body?.agent?.latestRunId;
  if (!isCursorCloudAgentId(agentId) || !isCursorCloudRunId(runId)) {
    return {
      ok: false,
      reason: "invalid_session",
      failure: unknownFailure("invalid_session").failure,
    };
  }
  await request.onStarted?.({ sessionId: agentId, runId });
  return waitForCursorCloudRun(
    { ...request, sessionId: agentId, runId },
    signal,
  );
}

export async function resumeCursorCloudAgent(request, signal) {
  if (!isCursorCloudAgentId(request.sessionId)) {
    return {
      ok: false,
      reason: "session_mismatch",
      failure: unknownFailure("unsupported_resume").failure,
    };
  }
  const created = await cursorRequest(
    request,
    "POST",
    `/v1/agents/${request.sessionId}/runs`,
    { prompt: { text: request.prompt } },
    signal,
  );
  if (!created.ok) {
    return created;
  }
  const runId = created.body?.id ?? created.body?.run?.id;
  if (!isCursorCloudRunId(runId)) {
    return {
      ok: false,
      reason: "invalid_session",
      failure: unknownFailure("invalid_session").failure,
    };
  }
  await request.onStarted?.({ sessionId: request.sessionId, runId });
  return waitForCursorCloudRun({ ...request, runId }, signal);
}

export async function cancelCursorCloudRun(request, signal) {
  if (!isCursorCloudAgentId(request.sessionId) || !isCursorCloudRunId(request.runId)) {
    return { ok: false, reason: "session_mismatch" };
  }
  return cursorRequest(
    request,
    "POST",
    `/v1/agents/${request.sessionId}/runs/${request.runId}/cancel`,
    {},
    signal,
  );
}

export async function readCursorCloudUsage(request, signal) {
  if (!isCursorCloudAgentId(request.sessionId)) {
    return { ok: true, usage: unknownUsage() };
  }
  const query = isCursorCloudRunId(request.runId)
    ? `?runId=${encodeURIComponent(request.runId)}`
    : "";
  const loaded = await cursorRequest(
    request,
    "GET",
    `/v1/agents/${request.sessionId}/usage${query}`,
    null,
    signal,
  );
  if (!loaded.ok) {
    return { ok: true, usage: unknownUsage() };
  }
  return { ok: true, usage: readUsage(loaded.body) };
}

async function waitForCursorCloudRun(request, signal) {
  const started = Date.now();
  while (true) {
    throwIfAborted(signal);
    const loaded = await cursorRequest(
      request,
      "GET",
      `/v1/agents/${request.sessionId}/runs/${request.runId}`,
      null,
      signal,
    );
    if (!loaded.ok) {
      return { ok: false, reason: "cloud_task_unconfirmed", failure: unknownFailure("cloud_task_unconfirmed").failure,
        sessionId: request.sessionId, runId: request.runId };
    }
    const status = loaded.body?.status;
    if (ACTIVE.has(status) || status === undefined) {
      await sleep(request.pollMs ?? 1_000, signal);
      continue;
    }
    if (!TERMINAL.has(status)) {
      return {
        ok: false,
        reason: "unknown_failure",
        failure: unknownFailure("unknown_run_status").failure,
        sessionId: request.sessionId,
        runId: request.runId,
        raw: loaded.body,
      };
    }
    const usage = await readCursorCloudUsage(request, signal);
    const branch = firstBranch(loaded.body);
    if (status !== "FINISHED") {
      return {
        ok: false,
        reason: status === "CANCELLED" ? "cancelled" : "unknown_failure",
        failure: unknownFailure(String(status).toLowerCase()).failure,
        sessionId: request.sessionId,
        runId: request.runId,
        candidateBranch: branch,
        usage: usage.usage,
        raw: loaded.body,
        durationMs: Date.now() - started,
      };
    }
    return {
      ok: true,
      text: typeof loaded.body?.result === "string" ? loaded.body.result : "",
      sessionId: request.sessionId,
      runId: request.runId,
      candidateBranch: branch,
      usage: usage.usage,
      raw: loaded.body,
      durationMs: Date.now() - started,
    };
  }
}

async function cursorRequest(request, method, path, body, signal) {
  throwIfAborted(signal);
  const apiKey = request.apiKey ?? process.env.CURSOR_API_KEY;
  if (typeof apiKey !== "string" || apiKey.trim() === "") {
    return {
      ok: false,
      reason: "missing_credentials",
      failure: unknownFailure("missing_credentials").failure,
    };
  }
  const base = request.baseUrl ?? transportForTests?.baseUrl ?? DEFAULT_BASE;
  const url = `${base}${path}`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
  const init = { method, headers, signal };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = transportForTests?.fetch
      ? await transportForTests.fetch(url, init)
      : await fetch(url, init);
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    return {
      ok: false,
      reason: "network_error",
      failure: { kind: "network_error", detail: "network_error", retryAt: null },
    };
  }
  const retryAt = retryAtFromResponse(response);
  let parsed = null;
  const text = await response.text();
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }
  const providerMessage = parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? null;
  if (response.status === 429 || response.status === 402 || response.status === 403 || !response.ok) {
    const classified = classifyProviderFailure({
      code: parsed?.error?.code ?? parsed?.code ?? (response.status === 429 ? "rate_limit_exceeded" : null),
      retryAt,
      message: typeof providerMessage === "string" ? providerMessage : null,
    });
    if (response.status === 429 && classified.kind !== "quota_exhausted") {
      classified.kind = "rate_limited";
      classified.detail = classified.detail === "turn_failed" ? "rate_limited" : classified.detail;
    } else if (classified.kind === "unknown_failure" && response.status !== 429) {
      classified.detail = `http_${response.status}`;
    }
    return {
      ok: false,
      reason: classified.kind,
      failure: classified,
      status: response.status,
      body: parsed,
    };
  }
  return { ok: true, status: response.status, body: parsed };
}

function retryAtFromResponse(response) {
  const retryAfter = response.headers?.get?.("retry-after") ?? response.headers?.get?.("Retry-After");
  if (typeof retryAfter === "string" && retryAfter.trim() !== "") {
    if (/^\d+$/.test(retryAfter.trim())) {
      return retryAtFromSeconds(Number(retryAfter.trim()));
    }
    return parseUtcInstant(retryAfter.trim());
  }
  const reset = response.headers?.get?.("x-ratelimit-reset");
  if (typeof reset === "string" && /^\d+$/.test(reset.trim())) {
    const millis = Number(reset.trim()) * 1000;
    if (Number.isFinite(millis)) {
      try {
        return new Date(millis).toISOString();
      } catch {
        return null;
      }
    }
  }
  return null;
}

function firstBranch(body) {
  const branches = body?.git?.branches;
  if (!Array.isArray(branches) || branches.length === 0) {
    return null;
  }
  const branch = branches[0]?.branch;
  return typeof branch === "string" && branch.trim() !== "" ? branch : null;
}

function readUsage(body) {
  const usage = body?.usage ?? body?.totalUsage ?? null;
  if (!isPlainObject(usage)) {
    return unknownUsage();
  }
  return {
    inputTokens: numberOrNull(usage.inputTokens ?? usage.input_tokens),
    outputTokens: numberOrNull(usage.outputTokens ?? usage.output_tokens),
    totalTokens: numberOrNull(usage.totalTokens ?? usage.total_tokens),
    cost: numberOrNull(usage.cost),
  };
}

function unknownUsage() {
  return {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    cost: null,
  };
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason;
  }
}

async function sleep(ms, signal) {
  throwIfAborted(signal);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
