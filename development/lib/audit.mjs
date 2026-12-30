import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, storedContents } from "./run-files.mjs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

const HASH_PATTERN = /^[0-9a-f]{64}$/;

export function hashAuditContents(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

export async function beginAuditSession(request) {
  if (request?.enabled !== true) {
    return { ok: true, enabled: false, session: null };
  }
  try {
    const directory = await prepareAuditDirectory(request.directory);
    const invocationId = safeInvocationId(request.invocationId);
    const recordDirectory = join(directory, invocationId);
    await mkdir(recordDirectory, { recursive: false, mode: 0o700 });
    await assertInside(directory, recordDirectory);

    const maxBytes =
      Number.isInteger(request.maxBytes) && request.maxBytes > 0
        ? request.maxBytes
        : null;
    const prompt = boundText(request.prompt ?? "", maxBytes);
    const schemaText =
      request.outputSchema === undefined || request.outputSchema === null
        ? ""
        : `${JSON.stringify(request.outputSchema, null, 2)}\n`;
    const schema = boundText(schemaText, maxBytes);

    const promptPath = join(recordDirectory, "prompt.txt");
    const schemaPath = join(recordDirectory, "schema.json");
    const stdoutPath = join(recordDirectory, "stdout.log");
    const stderrPath = join(recordDirectory, "stderr.log");
    const recordPath = join(recordDirectory, "record.json");

    const promptWrite = await writeExclusive(promptPath, prompt.text);
    const schemaWrite = await writeExclusive(schemaPath, schema.text);
    const stdoutHandle = await open(stdoutPath, "wx", 0o600);
    const stderrHandle = await open(stderrPath, "wx", 0o600);
    if (!promptWrite.ok || !schemaWrite.ok) {
      await closeQuietly(stdoutHandle);
      await closeQuietly(stderrHandle);
      return { ok: false, reason: "audit_write_failed", enabled: true };
    }

    const session = {
      enabled: true,
      directory,
      invocationId,
      recordDirectory,
      recordPath,
      promptPath,
      schemaPath,
      stdoutPath,
      stderrPath,
      maxBytes,
      stdoutHandle,
      stderrHandle,
      stdoutBytes: 0,
      stderrBytes: 0,
      truncated:
        prompt.truncated || schema.truncated || request.truncated === true,
      complete: false,
      writeFailed: false,
      closed: false,
      provider: optionalText(request.provider),
      model: optionalText(request.model),
      workspace: optionalText(request.workspace),
      startedAt: optionalText(request.startedAt) ?? new Date().toISOString(),
    };

    const initialized = await writeRecord(session, {
      sessionId: null,
      response: null,
      structuredOutput: null,
      endedAt: null,
      durationMs: null,
      exitCode: null,
      failure: null,
      usage: null,
      complete: false,
    });
    if (!initialized.ok) {
      await closeSessionHandles(session);
      return { ok: false, reason: "audit_write_failed", enabled: true };
    }
    return { ok: true, enabled: true, session, auditRef: initialized.auditRef };
  } catch {
    return { ok: false, reason: "audit_write_failed", enabled: true };
  }
}

export async function appendAuditStdout(session, chunk) {
  return appendAuditChunk(session, "stdout", chunk);
}

export async function appendAuditStderr(session, chunk) {
  return appendAuditChunk(session, "stderr", chunk);
}

export async function finalizeAuditSession(session, extras = {}) {
  if (session === null || session === undefined || session.enabled !== true) {
    return { ok: true, auditRef: null };
  }
  try {
    await closeSessionHandles(session);
    const written = await writeRecord(session, {
      sessionId: extras.sessionId ?? null,
      response: extras.response ?? null,
      structuredOutput: extras.structuredOutput ?? null,
      endedAt: extras.endedAt ?? new Date().toISOString(),
      durationMs: extras.durationMs ?? null,
      exitCode: extras.exitCode ?? null,
      failure:
        session.writeFailed === true
          ? { kind: "audit_write_failed", retryAt: null, detail: "audit_write_failed" }
          : extras.failure ?? null,
      usage: extras.usage ?? null,
      complete:
        extras.complete === true &&
        session.truncated !== true &&
        session.writeFailed !== true,
    });
    return written;
  } catch {
    return { ok: false, reason: "audit_write_failed", auditRef: null };
  }
}

export async function readAuditRecord(path) {
  const loaded = await loadAuditRecord(path);
  if (!loaded.ok && loaded.record === undefined) {
    return loaded;
  }
  return loaded;
}

export async function verifyAuditReference(request) {
  if (request === null || typeof request !== "object") {
    return { ok: false, reason: "invalid_audit_ref" };
  }
  const path = request.path;
  if (typeof path !== "string" || !isAbsolute(path)) {
    return { ok: false, reason: "invalid_audit_ref" };
  }
  let real;
  try {
    real = await realpath(path);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: "audit_unreadable" };
  }
  try {
    const inspected = await lstat(path);
    if (inspected.isSymbolicLink()) {
      return { ok: false, reason: "invalid_audit_ref" };
    }
    const parentReal = await realpath(dirname(path));
    if (real !== join(parentReal, basename(path))) {
      return { ok: false, reason: "invalid_audit_ref" };
    }
  } catch {
    return { ok: false, reason: "invalid_audit_ref" };
  }
  if (typeof request.directory === "string") {
    let root;
    try {
      root = await realpath(request.directory);
    } catch {
      return { ok: false, reason: "invalid_audit_ref" };
    }
    if (real !== root && !real.startsWith(`${root}${sep}`)) {
      return { ok: false, reason: "invalid_audit_ref" };
    }
  }

  let text;
  try {
    text = await readFile(real, "utf8");
  } catch {
    return { ok: false, reason: "audit_unreadable" };
  }
  const hash = hashAuditContents(text);
  if (request.hash !== undefined && request.hash !== hash) {
    return { ok: false, reason: "audit_hash_mismatch" };
  }

  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return { ok: false, reason: "audit_unreadable" };
  }
  if (
    typeof request.invocationId === "string" &&
    record.invocationId !== request.invocationId
  ) {
    return { ok: false, reason: "audit_identity_mismatch" };
  }

  const loaded = await loadAuditFiles(dirname(real), record);
  if (!loaded.ok) {
    return {
      ...loaded,
      verified: false,
      hash,
      path: real,
    };
  }
  if (loaded.hashesMatch !== true) {
    return {
      ok: false,
      reason: "audit_hash_mismatch",
      verified: false,
      record: loaded.record,
      hash,
      path: real,
    };
  }
  if (record.complete !== true) {
    return {
      ok: false,
      reason: "audit_incomplete",
      verified: false,
      record: loaded.record,
      hash,
      path: real,
    };
  }
  return {
    ok: true,
    verified: true,
    record: loaded.record,
    hash,
    path: real,
  };
}

async function loadAuditRecord(path) {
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
  const files = await loadAuditFiles(dirname(path), record, { allowMissing: true });
  const verified =
    files.ok === true &&
    files.hashesMatch === true &&
    record.complete === true;
  return {
    ok: true,
    readable: true,
    verified,
    record: {
      ...files.record,
      complete: verified,
    },
    hash: hashAuditContents(text),
    path,
  };
}

async function loadAuditFiles(directory, record, options = {}) {
  const prompt = await readOptional(join(directory, "prompt.txt"));
  const stdout = await readOptional(join(directory, "stdout.log"));
  const stderr = await readOptional(join(directory, "stderr.log"));
  const schema = await readOptional(join(directory, "schema.json"));
  const missing =
    prompt === null || stdout === null || stderr === null || schema === null;
  const hashesMatch =
    (prompt === null || hashAuditContents(prompt) === record.promptHash) &&
    (schema === null || hashAuditContents(schema) === record.schemaHash) &&
    (stdout === null || hashAuditContents(stdout) === record.stdoutHash) &&
    (stderr === null || hashAuditContents(stderr) === record.stderrHash);
  const readable = {
    ...record,
    prompt: prompt ?? "",
    stdout: stdout ?? "",
    stderr: stderr ?? "",
    outputSchema: parseSchema(schema),
    complete: false,
  };
  if (missing && options.allowMissing !== true) {
    return {
      ok: false,
      reason: "audit_incomplete",
      hashesMatch,
      record: readable,
    };
  }
  if (!hashesMatch && options.allowMissing !== true) {
    return {
      ok: false,
      reason: "audit_hash_mismatch",
      hashesMatch,
      record: readable,
    };
  }
  return {
    ok: !missing,
    hashesMatch,
    record: {
      ...readable,
      complete: !missing && hashesMatch && record.complete === true,
    },
  };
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
    invocationId: written.invocationId ?? null,
    truncated: written.truncated === true,
  };
}

async function appendAuditChunk(session, stream, chunk) {
  if (session === null || session?.enabled !== true || session.closed) {
    return { ok: false, reason: "audit_write_failed" };
  }
  const handle = stream === "stdout" ? session.stdoutHandle : session.stderrHandle;
  const key = stream === "stdout" ? "stdoutBytes" : "stderrBytes";
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (session.maxBytes !== null && session[key] >= session.maxBytes) {
    session.truncated = true;
    return { ok: true, truncated: true };
  }
  const take =
    session.maxBytes === null
      ? buffer.length
      : Math.min(buffer.length, session.maxBytes - session[key]);
  if (take < buffer.length) {
    session.truncated = true;
  }
  try {
    if (take > 0) {
      await handle.write(buffer.subarray(0, take));
      session[key] += take;
    }
    return { ok: true, truncated: session.truncated };
  } catch {
    session.writeFailed = true;
    return { ok: false, reason: "audit_write_failed" };
  }
}

async function writeRecord(session, extras) {
  const prompt = await readOptional(session.promptPath);
  const stdout = await readOptional(session.stdoutPath);
  const stderr = await readOptional(session.stderrPath);
  const schema = await readOptional(session.schemaPath);
  const record = {
    schemaVersion: 2,
    invocationId: session.invocationId,
    provider: session.provider,
    model: session.model,
    sessionId: optionalText(extras.sessionId),
    workspace: session.workspace,
    promptRef: "prompt.txt",
    schemaRef: "schema.json",
    stdoutRef: "stdout.log",
    stderrRef: "stderr.log",
    promptHash: hashAuditContents(prompt ?? ""),
    schemaHash: hashAuditContents(schema ?? ""),
    stdoutHash: hashAuditContents(stdout ?? ""),
    stderrHash: hashAuditContents(stderr ?? ""),
    response: extras.response ?? null,
    structuredOutput: extras.structuredOutput ?? null,
    startedAt: session.startedAt,
    endedAt: extras.endedAt ?? null,
    durationMs:
      Number.isFinite(extras.durationMs) && extras.durationMs >= 0
        ? extras.durationMs
        : null,
    exitCode: Number.isInteger(extras.exitCode) ? extras.exitCode : null,
    failure: extras.failure ?? null,
    usage: normalizeUsage(extras.usage),
    truncated: session.truncated === true,
    complete:
      extras.complete === true &&
      session.truncated !== true &&
      session.writeFailed !== true,
  };
  const serialized = storedContents(session.recordPath, `${JSON.stringify(record, null, 2)}\n`);
  await atomicWrite(session.recordPath, serialized);
  return {
    ok: true,
    path: session.recordPath,
    hash: hashAuditContents(serialized),
    truncated: record.truncated,
    complete: record.complete,
    invocationId: session.invocationId,
    auditRef: {
      path: session.recordPath,
      hash: hashAuditContents(serialized),
      invocationId: session.invocationId,
      truncated: record.truncated,
    },
  };
}

async function closeSessionHandles(session) {
  if (session.closed) {
    return;
  }
  session.closed = true;
  await closeQuietly(session.stdoutHandle);
  await closeQuietly(session.stderrHandle);
}

async function prepareAuditDirectory(directory) {
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    throw new Error("Audit directory must be an absolute path");
  }
  const resolved = resolve(directory);
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  await assertInside(resolved, resolved);
  return resolved;
}

async function assertInside(root, target) {
  const inspected = await lstat(target);
  if (inspected.isSymbolicLink()) {
    const realRoot = await realpath(root);
    const real = await realpath(target);
    if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) {
      throw new Error("Audit directory escaped the requested path");
    }
  }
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
    await closeQuietly(handle);
    return { ok: false, path };
  }
}

async function atomicWrite(path, contents) {
  const temporaryPath = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.close();
    await rename(temporaryPath, path);
  } catch (error) {
    await closeQuietly(handle);
    throw error;
  }
}

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function parseSchema(text) {
  if (text === null || text.trim() === "") {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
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

async function closeQuietly(handle) {
  if (handle === null || handle === undefined) {
    return;
  }
  try {
    await handle.close();
  } catch {
    // The handle may already be closed.
  }
}
