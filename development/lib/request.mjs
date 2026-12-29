import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

export async function readAgentRequest(input, adapterName) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${adapterName} adapter input must be an object`);
  }

  const prompt = input.prompt;
  if (typeof prompt !== "string" || prompt.trim() === "") {
    throw new Error(`${adapterName} adapter prompt must be a nonblank string`);
  }

  const cwd = input.cwd;
  if (typeof cwd !== "string" || cwd.trim() === "" || !isAbsolute(cwd)) {
    throw new Error(`${adapterName} adapter cwd must be an absolute project directory`);
  }

  let stats;
  try {
    stats = await stat(cwd);
  } catch {
    throw new Error(`${adapterName} adapter cwd must be an existing project directory`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`${adapterName} adapter cwd must be an existing project directory`);
  }

  const request = { prompt, cwd };

  if (input.schema !== undefined) {
    request.schema = input.schema;
  }

  if (input.model !== undefined) {
    if (typeof input.model !== "string" || input.model.trim() === "") {
      throw new Error(`${adapterName} adapter model must be a nonblank string`);
    }
    request.model = input.model;
  }

  if (input.sessionId !== undefined) {
    if (typeof input.sessionId !== "string" || input.sessionId.trim() === "") {
      throw new Error(`${adapterName} adapter sessionId must be a nonblank string`);
    }
    request.sessionId = input.sessionId;
  }

  if (input.audit !== undefined) {
    request.audit = readAuditRequest(input.audit, adapterName);
  }

  return request;
}

function readAuditRequest(value, adapterName) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${adapterName} adapter audit must be an object`);
  }
  if (value.enabled !== true) {
    return { enabled: false };
  }
  if (typeof value.directory !== "string" || value.directory.trim() === "" || !isAbsolute(value.directory)) {
    throw new Error(`${adapterName} adapter audit directory must be an absolute path`);
  }
  const audit = {
    enabled: true,
    directory: value.directory,
  };
  if (value.maxBytes !== undefined) {
    if (!Number.isInteger(value.maxBytes) || value.maxBytes <= 0) {
      throw new Error(`${adapterName} adapter audit maxBytes must be a positive integer`);
    }
    audit.maxBytes = value.maxBytes;
  }
  if (value.invocationId !== undefined) {
    if (typeof value.invocationId !== "string" || value.invocationId.trim() === "") {
      throw new Error(`${adapterName} adapter audit invocationId must be a nonblank string`);
    }
    audit.invocationId = value.invocationId;
  }
  return audit;
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const CURSOR_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_CLOUD_AGENT_ID =
  /^bc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_CLOUD_RUN_ID =
  /^run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCliFlagLike(value) {
  return typeof value === "string" && value.startsWith("-");
}

export function isCodexSessionId(value) {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !isCliFlagLike(value)
  );
}

export function isCursorSessionId(value) {
  return typeof value === "string" && CURSOR_SESSION_ID.test(value);
}

export function isCursorCloudAgentId(value) {
  return typeof value === "string" && CURSOR_CLOUD_AGENT_ID.test(value);
}

export function isCursorCloudRunId(value) {
  return typeof value === "string" && CURSOR_CLOUD_RUN_ID.test(value);
}

export function isCursorCompatibleSessionId(value) {
  return isCursorSessionId(value) || isCursorCloudAgentId(value);
}

export function sessionIdsMatch(actual, requested, { ignoreCase = false } = {}) {
  if (typeof actual !== "string" || typeof requested !== "string") {
    return false;
  }
  if (ignoreCase) {
    return actual.toLowerCase() === requested.toLowerCase();
  }
  return actual === requested;
}
