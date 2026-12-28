import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { getSignal } from "orcell/runtime";

let ioForTests = null;
let questionInProgress = false;

export function setAskHumanIoForTest(io) {
  ioForTests = io;
}

export function isAskHumanBusyForTest() {
  return questionInProgress;
}

export default async function askHuman(input) {
  const request = readRequest(input);
  const signal = getSignal();
  throwIfAborted(signal);

  let existing;
  try {
    existing = await readRecord(request.statePath);
  } catch {
    return blocked(request, "persist_failed");
  }
  if (existing !== null) {
    if (!sameDecision(existing, request)) {
      return blocked(request, "identity_mismatch");
    }
    if (existing.status === "answered") {
      return answered(existing);
    }
    if (existing.status !== "pending") {
      return blocked(request, "identity_mismatch");
    }
  }

  if (questionInProgress) {
    return blocked(request, "concurrent_question");
  }

  const pendingRecord = existing ?? pendingFromRequest(request);
  try {
    await writeRecord(request.statePath, pendingRecord);
  } catch {
    return blocked(request, "persist_failed");
  }

  const io = currentIo();
  if (!io.interactive) {
    return pending(request, "noninteractive");
  }

  questionInProgress = true;
  try {
    throwIfAborted(signal);
    const answer = await waitForAnswer(request, io, signal);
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
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("invalid");
    }
    return value;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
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

async function writeRecord(statePath, record) {
  await mkdir(dirname(statePath), { recursive: true });
  const temporaryPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  await rename(temporaryPath, statePath);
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
  const lines = createLineQueue(readline);

  const onAbort = () => {
    readline.close();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      throwIfAborted(signal);
      const raw = await lines.next(signal);
      if (raw === null) {
        throwIfAborted(signal);
        return null;
      }
      const parsed = interpretAnswer(raw, request.options);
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

function createLineQueue(readline) {
  const queued = [];
  let closed = false;
  let waiter = null;

  const onLine = (line) => {
    if (waiter !== null) {
      const current = waiter;
      waiter = null;
      current.resolve(line);
      return;
    }
    queued.push(line);
  };
  const onClose = () => {
    closed = true;
    if (waiter !== null) {
      const current = waiter;
      waiter = null;
      current.resolve(null);
    }
  };

  readline.on("line", onLine);
  readline.on("close", onClose);

  return {
    next(signal) {
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          if (waiter !== null) {
            waiter = null;
          }
          signal.removeEventListener("abort", onAbort);
          reject(signal.reason);
        };

        if (signal.aborted) {
          reject(signal.reason);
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
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    close() {
      readline.off("line", onLine);
      readline.off("close", onClose);
      if (waiter !== null) {
        const current = waiter;
        waiter = null;
        current.resolve(null);
      }
    },
  };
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
