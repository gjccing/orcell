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

  return request;
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
