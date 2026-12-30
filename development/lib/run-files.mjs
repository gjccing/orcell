// Stores per-action run files as records in the run's JSONL log.
// Callers keep using paths under `.workflow/development/<plan>/<run>/`.
// Those paths name records; only `state.json` is a real file there.
// Paths outside that layout, and files left by older runs, use the filesystem.
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalDirectory, hostRunLogPath, isSecretKey } from "./run-log.mjs";

const MARKER = `${sep}.workflow${sep}development${sep}`;
const RECORD_MARKER = '"runFile":';
const SEALED_KINDS = new Set(["git_intent", "git_commit_outcome", "verification_evidence"]);
const FORMATS = {
  pretty: (value) => `${JSON.stringify(value, null, 2)}\n`,
  compact: (value) => JSON.stringify(value),
};

const temporary = new Map();
const directories = new Set();
const cache = new Map();

export async function readFile(path, options) {
  const file = locate(path);
  if (file === null) return fsp.readFile(path, options);
  const text = lookup(file);
  if (text === undefined) return fsp.readFile(path, options);
  const encoding = typeof options === "string" ? options : options?.encoding;
  return encoding ? text : Buffer.from(text, "utf8");
}

export async function writeFile(path, contents, options) {
  const file = locate(path);
  if (file === null) return fsp.writeFile(path, contents, options);
  if (options?.flag === "wx" && exists(file)) throw fsError("EEXIST", path);
  store(file, toText(contents));
}

export async function open(path, flags, mode) {
  const file = locate(path);
  if (file === null) return fsp.open(path, flags, mode);
  if (flags !== "wx") throw fsError("EINVAL", path);
  if (exists(file)) throw fsError("EEXIST", path);
  const chunks = [];
  let streamed = false;
  let closed = false;
  if (file.temporary) temporary.set(file.path, "");
  else store(file, "");
  return {
    async writeFile(contents) {
      store(file, toText(contents));
    },
    async write(chunk) {
      streamed = true;
      chunks.push(Buffer.from(chunk));
    },
    async close() {
      if (closed) return;
      closed = true;
      if (streamed) store(file, Buffer.concat(chunks).toString("utf8"));
    },
  };
}

export async function rename(from, to) {
  const source = locate(from);
  const target = locate(to);
  if (source === null || target === null) return fsp.rename(from, to);
  const text = lookup(source);
  if (text === undefined) throw fsError("ENOENT", from);
  store(target, text);
  remove(source);
}

export async function unlink(path) {
  const file = locate(path);
  if (file === null || lookup(file) === undefined) return fsp.unlink(path);
  remove(file);
}

export async function mkdir(path, options) {
  const file = locate(path);
  if (file === null) return fsp.mkdir(path, options);
  if (!options?.recursive && (directoryExists(file) || exists(file))) throw fsError("EEXIST", path);
  directories.add(file.path);
}

export async function lstat(path, options) {
  const file = locate(path);
  if (file === null) return fsp.lstat(path, options);
  const text = lookup(file);
  const isDirectory = text === undefined && directoryExists(file);
  if (text === undefined && !isDirectory) return fsp.lstat(path, options);
  return {
    size: text === undefined ? 0 : Buffer.byteLength(text),
    isFile: () => !isDirectory,
    isDirectory: () => isDirectory,
    isSymbolicLink: () => false,
  };
}

export async function realpath(path, options) {
  const file = locate(path);
  if (file === null) return fsp.realpath(path, options);
  if (lookup(file) !== undefined || directoryExists(file)) return file.path;
  return fsp.realpath(path, options);
}

// The exact text `readFile` will return after `contents` is written to `path`.
export function storedContents(path, contents) {
  const file = locate(path);
  return file === null ? contents : redactContents(file.name, contents);
}

// Where a person can find the contents behind a run file path.
export function describeRunFile(path) {
  try {
    const file = locate(path);
    if (file === null) return path;
    const entry = readIndex(file.logDirectory).files.get(file.key);
    return entry === undefined ? path : `${entry.logPath}#${file.name}`;
  } catch {
    return path;
  }
}

function locate(path) {
  if (typeof path !== "string" || !isAbsolute(path) || !path.includes(MARKER)) return null;
  const resolved = resolve(path);
  const at = resolved.lastIndexOf(MARKER);
  const [planId, runId, ...rest] = resolved.slice(at + MARKER.length).split(sep);
  if (!planId || !runId || rest.length === 0) return null;
  const name = rest.join("/");
  if (name === "state.json") return null;
  const logDirectory = canonicalDirectory(join(resolved.slice(0, at), ".workflow"));
  const runDirectory = join(logDirectory, "development", planId, runId);
  const canonical = join(runDirectory, ...rest);
  if (relative(runDirectory, canonical).startsWith("..")) return null;
  // An audit or verify directory written by an older run stays on disk.
  if (rest.length > 1 && fs.existsSync(join(runDirectory, rest[0], rest[1]))) return null;
  return {
    path: canonical,
    logDirectory,
    planId,
    runId,
    name,
    key: `${planId}/${runId}/${name}`,
    temporary: name.endsWith(".tmp"),
  };
}

function lookup(file) {
  if (file.temporary) return temporary.get(file.path);
  return readIndex(file.logDirectory).files.get(file.key)?.text;
}

function exists(file) {
  return lookup(file) !== undefined || fs.existsSync(file.path);
}

function directoryExists(file) {
  if (directories.has(file.path)) return true;
  const prefix = `${file.key}/`;
  for (const key of readIndex(file.logDirectory).files.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function store(file, contents) {
  if (file.temporary) {
    temporary.set(file.path, contents);
    return;
  }
  append(file, encode(redactContents(file.name, contents)));
}

function remove(file) {
  if (file.temporary) temporary.delete(file.path);
  else append(file, { removed: true });
}

function append(file, payload) {
  const index = readIndex(file.logDirectory);
  const logPath = hostRunLogPath(file.logDirectory) ?? join(file.logDirectory, `${file.runId}.jsonl`);
  const record = {
    schemaVersion: 2,
    timestamp: new Date().toISOString(),
    type: recordType(file.name),
    planId: file.planId,
    runId: file.runId,
    runFile: file.name,
    revision: index.revision + 1,
    ...payload,
  };
  fs.mkdirSync(file.logDirectory, { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function recordType(name) {
  const base = basename(name);
  if (base === "record.json" && name.startsWith("audit/")) return "development.audit";
  if (base === "prompt.txt" || name.startsWith("prompt-")) return "development.prompt";
  if (base === "schema.json" || name.startsWith("schema-")) return "development.schema";
  if (name.startsWith("environment-")) return "development.environment";
  if (base.endsWith("stdout.log")) return "development.stdout";
  if (base.endsWith("stderr.log")) return "development.stderr";
  return "development.evidence";
}

function encode(text) {
  const value = parseObject(text);
  if (value !== null) {
    for (const [format, serialize] of Object.entries(FORMATS)) {
      if (serialize(value) === text) return { format, content: value };
    }
  }
  return { text };
}

function decode(record) {
  if (typeof record.text === "string") return record.text;
  const serialize = Object.hasOwn(FORMATS, record.format) ? FORMATS[record.format] : null;
  if (serialize === null || record.content === null || typeof record.content !== "object") {
    throw fsError("EIO", record.runFile);
  }
  return serialize(record.content);
}

function parseObject(text) {
  const start = text[0];
  if (start !== "{" && start !== "[") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Each `orcell exec` opens a new log, so a resumed run reads all of them.
function readIndex(logDirectory) {
  let names;
  try {
    names = fs.readdirSync(logDirectory).filter((name) => name.endsWith(".jsonl")).sort();
  } catch (error) {
    if (error.code === "ENOENT") names = [];
    else throw error;
  }
  const logs = names.map((name) => readLog(join(logDirectory, name)));
  const signature = logs.map((log) => `${log.path}:${log.version}`).join("|");
  const cached = cache.get(logDirectory);
  if (cached?.signature === signature) return cached;
  const records = logs.flatMap((log) => log.records).sort((a, b) => a.revision - b.revision);
  const files = new Map();
  for (const record of records) {
    if (record.text === undefined) files.delete(record.key);
    else files.set(record.key, record);
  }
  const index = { signature, files, revision: records.at(-1)?.revision ?? 0 };
  cache.set(logDirectory, index);
  return index;
}

let version = 0;

function readLog(path) {
  const stats = fs.lstatSync(path);
  if (!stats.isFile()) return { path, version: 0, records: [] };
  const cached = cache.get(path);
  if (cached && cached.ino === stats.ino && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs) {
    return cached;
  }
  const records = [];
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
    if (!line.includes(RECORD_MARKER)) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue; // A crash can leave the last line incomplete.
    }
    if (typeof record?.runFile !== "string" || !String(record.type).startsWith("development.")) continue;
    records.push({
      key: `${record.planId}/${record.runId}/${record.runFile}`,
      revision: Number.isInteger(record.revision) ? record.revision : 0,
      logPath: path,
      text: record.removed === true ? undefined : decode(record),
    });
  }
  const log = { path, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs, version: ++version, records };
  cache.set(path, log);
  return log;
}

function redactContents(name, text) {
  const secrets = environmentSecrets();
  const encoded = encode(text);
  if (encoded.format === undefined) return redactText(text, secrets);
  // Sealed Git evidence holds only paths and hashes, and its seal covers them.
  if (SEALED_KINDS.has(encoded.content.kind) && typeof encoded.content.hash === "string") return text;
  const schema = recordType(name) === "development.schema";
  return FORMATS[encoded.format](redactValue(encoded.content, secrets, schema));
}

function redactValue(value, secrets, schema) {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets, schema));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    !schema && isSecretKey(key) && typeof child === "string" && child !== ""
      ? "[redacted]"
      : redactValue(child, secrets, schema),
  ]));
}

function environmentSecrets() {
  return Object.entries(process.env)
    .filter(([key, value]) =>
      /(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/i.test(key) &&
      typeof value === "string" && value.length >= 8)
    .map(([, value]) => value)
    .sort((a, b) => b.length - a.length);
}

const CREDENTIAL_NAME = String.raw`(?:api[_-]?key|access[_-]?token|auth[_-]?token|bot[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|password|passwd)`;
const ASSIGNMENT = new RegExp(
  String.raw`((?<![A-Za-z0-9])${CREDENTIAL_NAME}\\?["']?[ \t]*[:=][ \t]*\\?["'\x60]?)([A-Za-z0-9_\-./+=~]{8,})`,
  "gi",
);
const KNOWN_TOKEN = /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|key_[a-f0-9]{32,}|crsr_[A-Za-z0-9]{20,})\b/g;

// Prompts and results carry source code, so only credential-shaped values go.
function redactText(text, secrets) {
  let redacted = text;
  for (const secret of secrets) redacted = redacted.split(secret).join("[redacted]");
  return redacted
    .replace(/\b(Bearer|Bot)[ \t]+([A-Za-z0-9_\-./+=~]{8,})/g, (match, scheme, value) =>
      scheme === "Bearer" || looksSecret(value) ? `${scheme} [redacted]` : match)
    .replace(KNOWN_TOKEN, "[redacted]")
    .replace(ASSIGNMENT, (match, prefix, value) => (looksSecret(value) ? `${prefix}[redacted]` : match));
}

function looksSecret(value) {
  return /\d/.test(value) && /[A-Za-z]/.test(value);
}

function toText(contents) {
  return typeof contents === "string" ? contents : Buffer.from(contents).toString("utf8");
}

function fsError(code, path) {
  return Object.assign(new Error(`${code}: ${path}`), { code, path });
}
