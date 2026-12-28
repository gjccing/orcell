import { getSignal } from "orcell/runtime";
import { collectBounded, runProcess, throwIfAborted, unknownFailure } from "../lib/process.mjs";
import { isPlainObject, readAgentRequest } from "../lib/request.mjs";
import { compileCallerSchema, validateAgainstSchema } from "../lib/schema.mjs";

const DEFAULT_EXECUTABLE = "cursor-agent";
const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  if (
    request.sessionId !== undefined &&
    !SESSION_ID_PATTERN.test(request.sessionId)
  ) {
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

  const processResult = await runProcess({
    executable: executableForTests ?? DEFAULT_EXECUTABLE,
    args,
    cwd: request.cwd,
    prompt,
    signal,
  });

  if (!processResult.ok) {
    return processResult;
  }

  return parseCursorOutput(processResult, compiled.validate);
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

function parseCursorOutput(processResult, validate) {
  const parsedJson = parseJsonObject(processResult.stdout);
  const sessionId =
    parsedJson !== null &&
    typeof parsedJson.session_id === "string" &&
    parsedJson.session_id.trim() !== ""
      ? parsedJson.session_id
      : null;

  if (processResult.exitCode !== 0) {
    return unknownFailure("nonzero_exit", sessionId);
  }

  if (
    parsedJson === null ||
    parsedJson.type !== "result" ||
    parsedJson.subtype !== "success" ||
    parsedJson.is_error !== false ||
    typeof parsedJson.result !== "string"
  ) {
    return unknownFailure("invalid_structured_output", sessionId);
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

function parseJsonObject(stdout) {
  try {
    const value = JSON.parse(stdout);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}
