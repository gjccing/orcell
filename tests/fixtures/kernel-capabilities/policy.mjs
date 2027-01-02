import { CancellationError } from "orcell";
import { bindCallback, cancel, defer, getSignal, invoke, releaseTask, settle, unschedule } from "orcell/runtime";

export const history = [];
export const failures = [];
export let ready;
let backgroundStarted;
export function reset() {
  history.length = 0;
  failures.length = 0;
  ready = Promise.withResolvers();
}

export async function background({ attempt }) {
  backgroundStarted.resolve();
  await new Promise(resolve => setImmediate(resolve));
  history.push("drained " + attempt);
}

export async function work({ mode, attempt }) {
  const signal = getSignal();
  history.push("start " + attempt);
  unschedule("background");
  backgroundStarted = Promise.withResolvers();
  const id = invoke("background", { attempt });
  defer(async () => {
    await settle(id);
    releaseTask(id);
  });
  defer(async () => {
    await new Promise(resolve => setImmediate(resolve));
    history.push("cleanup " + attempt);
  });
  await backgroundStarted.promise;
  if (mode === "cancel" || mode === "deadline" || (mode === "slow-first" && attempt === 1)) {
    ready.resolve();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    signal.throwIfAborted();
  }
  if (mode === "exhaust" || (mode === "fail-first" && attempt === 1)) {
    const error = new CancellationError("module failure " + attempt);
    failures.push(error);
    throw error;
  }
  return { attempt };
}

async function timedAttempt(mode, attempt) {
  const id = invoke("operand", { mode, attempt }, { failure: "isolated" });
  const deadline = Error("deadline " + attempt);
  let cancellation;
  const timer = setTimeout(bindCallback(() => {
    history.push("timer " + attempt);
    cancellation = cancel(id, deadline);
  }), 1000);
  try {
    const outcome = await settle(id);
    if (outcome.status === "cancelled" && outcome.reason.reason === deadline) {
      return { status: "timeout", error: deadline };
    }
    return outcome;
  } finally {
    clearTimeout(timer);
    await cancellation;
    releaseTask(id);
    history.push("released " + attempt);
  }
}

export default async function driver({ mode }) {
  unschedule("operand");
  const signal = getSignal();
  const limit = mode === "deadline" ? 1 : 2;
  for (let attempt = 1; attempt <= limit; attempt++) {
    signal.throwIfAborted();
    const outcome = await timedAttempt(mode, attempt);
    if (outcome.status === "completed") return outcome.result;
    if (outcome.status === "cancelled") throw outcome.reason;
    if (attempt === limit) throw outcome.error;
  }
}
