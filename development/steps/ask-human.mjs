import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "../lib/run-files.mjs";
import { dirname, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { getSignal } from "orcell/runtime";

const UTC_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

let ioForTests = null;
let persistForTests = null;
let questionInProgress = false;

export function setAskHumanIoForTest(io) {
  ioForTests = io;
}

export function setAskHumanPersistForTest(hooks) {
  persistForTests = hooks;
}

export function isAskHumanBusyForTest() {
  return questionInProgress;
}

export default async function askHuman(input) {
  const request = readRequest(input);
  let signal;
  try {
    signal = getSignal();
  } catch {
    signal = new AbortController().signal;
  }
  throwIfAborted(signal);

  if (questionInProgress) {
    return blocked(request, "concurrent_question");
  }
  questionInProgress = true;

  try {
    let existing;
    try {
      existing = await readRecord(request.statePath);
    } catch {
      return blocked(request, "persist_failed");
    }

    if (existing.present) {
      const checked = validateRecord(existing.value);
      if (!checked.ok) {
        return blocked(request, "invalid_record");
      }
      if (!sameDecision(checked.record, request)) {
        return blocked(request, "identity_mismatch");
      }
      if (checked.record.status === "answered") {
        return answered(checked.record);
      }
    }

    const pendingRecord = existing.present
      ? validateRecord(existing.value).record
      : pendingFromRequest(request);
    try {
      await writeRecord(request.statePath, pendingRecord);
    } catch {
      return blocked(request, "persist_failed");
    }

    const io = currentIo();
    if (!io.interactive) {
      return pending(request, "noninteractive");
    }

    throwIfAborted(signal);
    let answer;
    try {
      answer = await waitForAnswer(request, io, signal);
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason;
      }
      if (error && typeof error === "object" && error.code === "stdin_error") {
        return blocked(request, "stdin_error");
      }
      throw error;
    }
    throwIfAborted(signal);
    if (answer === null) {
      return pending(request, "eof");
    }

    const answeredRecord = {
      ...pendingRecord,
      status: "answered",
      answer,
      updatedAt: nowIso(),
      answeredAt: nowIso(),
    };
    try {
      await writeRecord(request.statePath, answeredRecord);
    } catch {
      return blocked(request, "persist_failed");
    }
    return answered(answeredRecord);
  } finally {
    questionInProgress = false;
  }
}

function readRequest(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Human interaction input must be an object");
  }

  const decisionId = requiredText(input.decisionId, "decisionId");
  const phase = requiredText(input.phase, "phase");
  const question = requiredText(input.question, "question");
  const statePath = requiredText(input.statePath, "statePath");
  if (!isAbsolute(statePath)) {
    throw new Error("Human interaction statePath must be an absolute path");
  }

  if (!Array.isArray(input.options)) {
    throw new Error("Human interaction options must be an array");
  }
  const options = input.options.map((option, index) => {
    if (typeof option !== "string" || option.trim() === "") {
      throw new Error(`Human interaction options[${index}] must be a nonblank string`);
    }
    return option;
  });

  return {
    decisionId,
    phase,
    question,
    options,
    recommendation: optionalText(input.recommendation, "recommendation"),
    evidence: optionalText(input.evidence, "evidence"),
    independentWork: optionalText(input.independentWork, "independentWork"),
    statePath,
  };
}

function requiredText(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Human interaction ${field} must be a nonblank string`);
  }
  return value;
}

function optionalText(value, field) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(`Human interaction ${field} must be a string`);
  }
  return value;
}

function currentIo() {
  if (ioForTests !== null) {
    return {
      stdin: ioForTests.stdin,
      stderr: ioForTests.stderr,
      interactive: ioForTests.interactive === true,
    };
  }
  return {
    stdin: process.stdin,
    stderr: process.stderr,
    interactive: process.stdin.isTTY === true,
  };
}

async function readRecord(statePath) {
  try {
    const text = await readFile(statePath, "utf8");
    try {
      return { present: true, value: JSON.parse(text) };
    } catch {
      return { present: true, value: { invalid: true } };
    }
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { present: false };
    }
    throw error;
  }
}

function validateRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false };
  }
  if (
    typeof value.decisionId !== "string" ||
    value.decisionId.trim() === "" ||
    typeof value.phase !== "string" ||
    value.phase.trim() === "" ||
    typeof value.question !== "string" ||
    value.question.trim() === "" ||
    !Array.isArray(value.options) ||
    !value.options.every((option) => typeof option === "string" && option.trim() !== "") ||
    !isOptionalStoredText(value.recommendation) ||
    !isOptionalStoredText(value.evidence) ||
    !isOptionalStoredText(value.independentWork) ||
    !isUtcInstant(value.createdAt) ||
    !isUtcInstant(value.updatedAt)
  ) {
    return { ok: false };
  }

  if (value.status === "pending") {
    if (value.answer !== null || value.answeredAt !== null) {
      return { ok: false };
    }
    return { ok: true, record: value };
  }

  if (value.status === "answered") {
    if (
      typeof value.answer !== "string" ||
      value.answer.trim() === "" ||
      !isUtcInstant(value.answeredAt)
    ) {
      return { ok: false };
    }
    return { ok: true, record: value };
  }

  return { ok: false };
}

function isOptionalStoredText(value) {
  return value === null || typeof value === "string";
}

function isUtcInstant(value) {
  if (typeof value !== "string" || !UTC_INSTANT.test(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return false;
  }
  const date = new Date(parsed);
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day
  );
}

function sameDecision(record, request) {
  return (
    record.decisionId === request.decisionId &&
    record.phase === request.phase &&
    record.question === request.question &&
    sameOptions(record.options, request.options) &&
    (record.recommendation ?? null) === request.recommendation &&
    (record.evidence ?? null) === request.evidence &&
    (record.independentWork ?? null) === request.independentWork
  );
}

function sameOptions(left, right) {
  return (
    Array.isArray(left) &&
    left.length === right.length &&
    left.every((option, index) => option === right[index])
  );
}

function pendingFromRequest(request) {
  const timestamp = nowIso();
  return {
    decisionId: request.decisionId,
    phase: request.phase,
    question: request.question,
    options: request.options,
    recommendation: request.recommendation,
    evidence: request.evidence,
    independentWork: request.independentWork,
    status: "pending",
    answer: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    answeredAt: null,
  };
}

function currentPersist() {
  if (persistForTests !== null) {
    return persistForTests;
  }
  return {
    writeFile: (handle, contents) => handle.writeFile(contents, "utf8"),
    rename,
  };
}

async function writeRecord(statePath, record) {
  await mkdir(dirname(statePath), { recursive: true });
  const temporaryPath = `${statePath}.${process.pid}.${randomBytes(16).toString("hex")}.tmp`;
  const persist = currentPersist();
  let handle = null;
  let created = false;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    created = true;
    await persist.writeFile(handle, `${JSON.stringify(record, null, 2)}\n`);
    await handle.close();
    handle = null;
    await persist.rename(temporaryPath, statePath);
  } catch (error) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // The handle may already be closed.
      }
    }
    if (created) {
      try {
        await unlink(temporaryPath);
      } catch {
        // The temporary file may already have been moved or removed.
      }
    }
    throw error;
  }
}

function displayQuestion(request, stderr) {
  const lines = [
    `Phase: ${request.phase}`,
    `Decision: ${request.decisionId}`,
    `Question: ${request.question}`,
  ];
  if (request.options.length > 0) {
    lines.push("Options:");
    for (const [index, option] of request.options.entries()) {
      lines.push(`  ${index + 1}. ${option}`);
    }
  }
  if (request.recommendation !== null && request.recommendation.trim() !== "") {
    lines.push(`Recommendation: ${request.recommendation}`);
  }
  if (request.evidence !== null && request.evidence.trim() !== "") {
    lines.push(`Evidence: ${request.evidence}`);
  }
  if (request.independentWork !== null && request.independentWork.trim() !== "") {
    lines.push(`Independent work: ${request.independentWork}`);
  }
  lines.push("Answer:");
  stderr.write(`${lines.join("\n")}\n`);
}

function interpretAnswer(raw, options) {
  const text = raw.replace(/\r$/, "");
  if (text.trim() === "") {
    return { ok: false };
  }
  if (options.length > 0 && /^[0-9]+$/.test(text.trim())) {
    const index = Number(text.trim());
    if (index >= 1 && index <= options.length) {
      return { ok: true, answer: options[index - 1] };
    }
    return { ok: false };
  }
  return { ok: true, answer: text };
}

async function waitForAnswer(request, io, signal) {
  displayQuestion(request, io.stderr);

  const readline = createInterface({
    input: io.stdin,
    output: io.stderr,
    terminal: false,
  });
  const lines = createLineQueue(readline, io.stdin);

  const onAbort = () => {
    readline.close();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      throwIfAborted(signal);
      const raw = await lines.next(signal);
      throwIfAborted(signal);
      if (raw === null) {
        return null;
      }
      const parsed = interpretAnswer(raw, request.options);
      throwIfAborted(signal);
      if (parsed.ok) {
        return parsed.answer;
      }
      io.stderr.write("Invalid answer. Enter a listed number or a non-empty reply.\n");
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    lines.close();
    readline.close();
    readline.removeAllListeners();
  }
}

function createLineQueue(readline, stdin) {
  const queued = [];
  let closed = false;
  let failure = null;
  let waiter = null;

  const settleWaiter = (callback) => {
    if (waiter === null) {
      return;
    }
    const current = waiter;
    waiter = null;
    callback(current);
  };

  const onLine = (line) => {
    if (waiter !== null) {
      settleWaiter((current) => current.resolve(line));
      return;
    }
    queued.push(line);
  };
  const onClose = () => {
    closed = true;
    settleWaiter((current) => current.resolve(null));
  };
  const onError = () => {
    failure = stdinError();
    closed = true;
    settleWaiter((current) => current.reject(failure));
  };

  readline.on("line", onLine);
  readline.on("close", onClose);
  readline.on("error", onError);
  stdin.on("error", onError);

  return {
    next(signal) {
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          waiter = null;
          signal.removeEventListener("abort", onAbort);
          reject(signal.reason);
        };

        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        if (failure !== null) {
          reject(failure);
          return;
        }
        if (queued.length > 0) {
          resolve(queued.shift());
          return;
        }
        if (closed) {
          resolve(null);
          return;
        }

        waiter = {
          resolve: (value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          reject: (error) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    close() {
      readline.off("line", onLine);
      readline.off("close", onClose);
      readline.off("error", onError);
      stdin.off("error", onError);
      settleWaiter((current) => current.resolve(null));
    },
  };
}

function stdinError() {
  const error = new Error("stdin_error");
  error.code = "stdin_error";
  return error;
}

function answered(record) {
  return {
    status: "answered",
    decisionId: record.decisionId,
    phase: record.phase,
    question: record.question,
    answer: record.answer,
    answeredAt: record.answeredAt,
  };
}

function pending(request, reason) {
  return {
    status: "pending",
    decisionId: request.decisionId,
    phase: request.phase,
    question: request.question,
    reason,
  };
}

function blocked(request, reason) {
  return {
    status: "blocked",
    decisionId: request.decisionId,
    phase: request.phase,
    question: request.question,
    reason,
  };
}

function throwIfAborted(signal) {
  if (signal.aborted) {
    throw signal.reason;
  }
}

function nowIso() {
  return new Date().toISOString();
}
