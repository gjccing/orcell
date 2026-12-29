import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";

const HASH_PATTERN = /^[0-9a-f]{64}$/;

export function hashAuditContents(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

export async function writeAuditRecord(request) {
  const directory = await prepareAuditDirectory(request.directory);
  const invocationId = safeInvocationId(request.invocationId);
  const recordDirectory = join(directory, invocationId);
  await mkdir(recordDirectory, { recursive: false, mode: 0o700 });

  const maxBytes =
    Number.isInteger(request.maxBytes) && request.maxBytes > 0
      ? request.maxBytes
      : null;
  const prompt = boundText(request.prompt ?? "", maxBytes);
  const stdout = boundText(request.stdout ?? "", maxBytes);
  const stderr = boundText(request.stderr ?? "", maxBytes);
  const truncated =
    request.truncated === true ||
    prompt.truncated ||
    stdout.truncated ||
    stderr.truncated;

  const record = {
    schemaVersion: 1,
    invocationId,
    provider: optionalText(request.provider),
    model: optionalText(request.model),
    sessionId: optionalText(request.sessionId),
    workspace: optionalText(request.workspace),
    prompt: prompt.text,
    outputSchema: request.outputSchema ?? null,
    stdout: stdout.text,
    stderr: stderr.text,
    response: request.response ?? null,
    structuredOutput: request.structuredOutput ?? null,
    startedAt: optionalText(request.startedAt),
    endedAt: optionalText(request.endedAt),
    durationMs:
      Number.isFinite(request.durationMs) && request.durationMs >= 0
        ? request.durationMs
        : null,
    exitCode: Number.isInteger(request.exitCode) ? request.exitCode : null,
    failure: request.failure ?? null,
    usage: normalizeUsage(request.usage),
    truncated,
    complete: truncated !== true && request.complete !== false,
  };

  const promptWrite = await writeExclusive(
    join(recordDirectory, "prompt.txt"),
    prompt.text,
  );
  const stdoutWrite = await writeExclusive(
    join(recordDirectory, "stdout.log"),
    stdout.text,
  );
  const stderrWrite = await writeExclusive(
    join(recordDirectory, "stderr.log"),
    stderr.text,
  );
  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  const recordWrite = await writeExclusive(
    join(recordDirectory, "record.json"),
    serialized,
  );

  if (!promptWrite.ok || !stdoutWrite.ok || !stderrWrite.ok || !recordWrite.ok) {
    return {
      ok: false,
      reason: "audit_write_failed",
      truncated,
      path: join(recordDirectory, "record.json"),
    };
  }

  return {
    ok: true,
    path: recordWrite.path,
    hash: hashAuditContents(serialized),
    truncated,
    complete: record.complete,
    invocationId,
  };
}

export async function readAuditRecord(path) {
  if (typeof path !== "string" || !isAbsolute(path)) {
    return { ok: false, reason: "invalid_audit_ref" };
  }
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: "audit_unreadable" };
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return { ok: false, reason: "audit_unreadable" };
  }
  return {
    ok: true,
    record,
    hash: hashAuditContents(text),
    path,
  };
}

export async function persistAdapterAudit(request) {
  if (request.audit?.enabled !== true) {
    return { ok: true, auditRef: null };
  }
  try {
    const written = await writeAuditRecord({
      directory: request.audit.directory,
      invocationId: request.audit.invocationId,
      maxBytes: request.audit.maxBytes,
      provider: request.provider,
      model: request.model ?? null,
      sessionId: request.sessionId ?? null,
      workspace: request.workspace ?? null,
      prompt: request.prompt ?? "",
      outputSchema: request.outputSchema ?? null,
      stdout: request.stdout ?? "",
      stderr: request.stderr ?? "",
      response: request.response ?? null,
      structuredOutput: request.structuredOutput ?? null,
      startedAt: request.startedAt ?? null,
      endedAt: request.endedAt ?? null,
      durationMs: request.durationMs ?? null,
      exitCode: request.exitCode ?? null,
      failure: request.failure ?? null,
      usage: request.usage ?? null,
      truncated: request.truncated === true,
      complete: request.complete !== false,
    });
    if (!written.ok) {
      return { ok: false, reason: written.reason, auditRef: auditReference(written) };
    }
    return { ok: true, auditRef: auditReference(written) };
  } catch {
    return { ok: false, reason: "audit_write_failed", auditRef: null };
  }
}

export function auditReference(written) {
  if (written === null || written === undefined || written.ok !== true) {
    return null;
  }
  if (typeof written.path !== "string" || !HASH_PATTERN.test(written.hash)) {
    return null;
  }
  return {
    path: written.path,
    hash: written.hash,
    truncated: written.truncated === true,
  };
}

async function prepareAuditDirectory(directory) {
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    throw new Error("Audit directory must be an absolute path");
  }
  const resolved = resolve(directory);
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  const inspected = await lstat(resolved);
  if (inspected.isSymbolicLink()) {
    const real = await realpath(resolved);
    if (real !== resolved && !real.startsWith(`${resolved}${sep}`)) {
      throw new Error("Audit directory escaped the requested path");
    }
  }
  return resolved;
}

function safeInvocationId(value) {
  if (typeof value === "string" && /^[A-Za-z0-9._-]+$/.test(value)) {
    return value;
  }
  return `${Date.now()}-${randomBytes(8).toString("hex")}`;
}

async function writeExclusive(path, contents) {
  let handle = null;
  try {
    handle = await open(path, "wx", 0o600);
    await handle.writeFile(contents, "utf8");
    await handle.close();
    return { ok: true, path };
  } catch {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // The handle may already be closed.
      }
    }
    return { ok: false, path };
  }
}

function boundText(value, maxBytes) {
  const text = typeof value === "string" ? value : "";
  if (maxBytes === null) {
    return { text, truncated: false };
  }
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) {
    return { text, truncated: false };
  }
  return {
    text: buffer.subarray(0, maxBytes).toString("utf8"),
    truncated: true,
  };
}

function normalizeUsage(value) {
  if (value === null || value === undefined) {
    return {
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      cost: null,
    };
  }
  return {
    inputTokens: optionalNumber(value.inputTokens ?? value.input_tokens),
    outputTokens: optionalNumber(value.outputTokens ?? value.output_tokens),
    totalTokens: optionalNumber(value.totalTokens ?? value.total_tokens),
    cost: optionalNumber(value.cost),
  };
}

function optionalNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function optionalText(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}
