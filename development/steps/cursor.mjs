import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { getSignal } from "orcell/runtime";

const DEFAULT_EXECUTABLE = "cursor-agent";
const OUTPUT_LIMIT_BYTES = 1_048_576;
const STOP_GRACE_MS = 2_000;

const FIXED_ARGS_PREFIX = Object.freeze([
  "--print",
  "--output-format",
  "text",
  "--trust",
  "--workspace",
]);

let executableForTests = null;

export function setCursorAdapterExecutableForTest(executable) {
  executableForTests = executable;
}

export default async function cursorAdapter(input) {
  const request = await readRequest(input);
  const signal = getSignal();
  throwIfAborted(signal);

  const executable = executableForTests ?? DEFAULT_EXECUTABLE;
  const args = [...FIXED_ARGS_PREFIX, request.cwd];

  return await runCursorAgent({
    executable,
    args,
    cwd: request.cwd,
    prompt: request.prompt,
    signal,
  });
}

async function readRequest(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Cursor adapter input must be an object");
  }

  const prompt = input.prompt;
  if (typeof prompt !== "string" || prompt.trim() === "") {
    throw new Error("Cursor adapter prompt must be a nonblank string");
  }

  const cwd = input.cwd;
  if (typeof cwd !== "string" || cwd.trim() === "") {
    throw new Error("Cursor adapter cwd must be an absolute project directory");
  }
  if (!isAbsolute(cwd)) {
    throw new Error("Cursor adapter cwd must be an absolute project directory");
  }

  let stats;
  try {
    stats = await stat(cwd);
  } catch {
    throw new Error("Cursor adapter cwd must be an existing project directory");
  }
  if (!stats.isDirectory()) {
    throw new Error("Cursor adapter cwd must be an existing project directory");
  }

  return { prompt, cwd };
}

function throwIfAborted(signal) {
  if (signal.aborted) {
    throw signal.reason;
  }
}

async function runCursorAgent({ executable, args, cwd, prompt, signal }) {
  throwIfAborted(signal);

  const child = spawn(executable, args, {
    cwd,
    env: process.env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const stdout = collectBounded(child.stdout, OUTPUT_LIMIT_BYTES);
  const stderr = collectBounded(child.stderr, OUTPUT_LIMIT_BYTES);

  let spawnError = null;
  const closed = new Promise((resolve) => {
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code, exitSignal) => {
      resolve({ code, exitSignal });
    });
  });

  let stopping = false;
  const stopChild = () => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    stopping = true;
    try {
      child.kill("SIGTERM");
    } catch {
      // The process may already have exited.
    }
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may already have exited.
        }
      }
    }, STOP_GRACE_MS);
    killTimer.unref?.();
    closed.finally(() => {
      clearTimeout(killTimer);
    });
  };

  const onAbort = () => {
    stopChild();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal.aborted) {
      stopChild();
    } else {
      try {
        child.stdin.end(prompt, "utf8");
      } catch {
        stopChild();
      }
    }

    const outcome = await closed;
    await Promise.all([stdout.done, stderr.done]);

    if (signal.aborted) {
      throw signal.reason;
    }

    if (spawnError) {
      throw new Error("Cursor agent failed to start");
    }

    if (stdout.overflow || stderr.overflow) {
      throw new Error(
        `Cursor agent output exceeded the ${OUTPUT_LIMIT_BYTES}-byte capture limit`,
      );
    }

    if (outcome.exitSignal) {
      throw new Error("Cursor agent terminated abnormally");
    }

    if (outcome.code !== 0) {
      throw new Error(
        `Cursor agent exited with code ${outcome.code === null ? "unknown" : outcome.code}`,
      );
    }

    return {
      text: stdout.text,
      exitCode: 0,
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    child.stdin?.removeAllListeners();
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
    child.removeAllListeners();
  }
}

function collectBounded(stream, limit) {
  const chunks = [];
  let captured = 0;
  let total = 0;
  let overflow = false;

  const onData = (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (captured < limit) {
      const take = Math.min(buffer.length, limit - captured);
      chunks.push(buffer.subarray(0, take));
      captured += take;
    }
    if (total > limit) {
      overflow = true;
    }
  };

  stream.on("data", onData);

  const done = new Promise((resolve) => {
    const finish = () => {
      stream.off("data", onData);
      resolve();
    };
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", finish);
  });

  return {
    done,
    get overflow() {
      return overflow;
    },
    get text() {
      return Buffer.concat(chunks, captured).toString("utf8");
    },
  };
}
