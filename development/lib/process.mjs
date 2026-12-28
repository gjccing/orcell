import { spawn } from "node:child_process";

export const OUTPUT_LIMIT_BYTES = 1_048_576;
export const STOP_GRACE_MS = 2_000;

export function throwIfAborted(signal) {
  if (signal.aborted) {
    throw signal.reason;
  }
}

export function unknownFailure(detail, sessionId = null) {
  return {
    ok: false,
    failure: {
      kind: "unknown_failure",
      retryAt: null,
      detail,
    },
    sessionId,
  };
}

export async function runProcess({ executable, args, cwd, prompt, signal }) {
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

  let stdinFailed = false;
  const onStdinError = () => {
    stdinFailed = true;
    if (!signal.aborted) {
      stopChild();
    }
  };
  child.stdin?.on("error", onStdinError);

  const onAbort = () => {
    stopChild();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const streamsDone = Promise.all([stdout.done, stderr.done]).then(
    () => true,
    () => {
      if (!signal.aborted) {
        stopChild();
      }
      return false;
    },
  );

  try {
    if (signal.aborted) {
      stopChild();
    } else if (prompt === null) {
      child.stdin?.end();
    } else {
      try {
        child.stdin.end(prompt, "utf8");
      } catch {
        stdinFailed = true;
        stopChild();
      }
    }

    const outcome = await closed;
    const streamsOk = await streamsDone;

    if (signal.aborted) {
      throw signal.reason;
    }

    if (spawnError) {
      return unknownFailure("spawn_failed");
    }

    if (!streamsOk) {
      return unknownFailure("stream_error");
    }

    if (stdinFailed) {
      return unknownFailure("stdin_error");
    }

    if (stdout.overflow || stderr.overflow) {
      return unknownFailure("output_limit");
    }

    if (outcome.exitSignal) {
      return unknownFailure("abnormal_termination");
    }

    return {
      ok: true,
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode: outcome.code,
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    child.stdin?.off("error", onStdinError);
    child.stdin?.removeAllListeners();
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
    child.removeAllListeners();
  }
}

export function collectBounded(stream, limit) {
  const chunks = [];
  let captured = 0;
  let total = 0;
  let overflow = false;

  if (stream === null) {
    return {
      done: Promise.reject(new Error("stream read failed")),
      get overflow() {
        return overflow;
      },
      get text() {
        return "";
      },
    };
  }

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

  const done = new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onClose);
      stream.off("error", onError);
    };

    const settle = (callback) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      callback();
    };

    let ended = false;

    const onEnd = () => {
      ended = true;
      settle(resolve);
    };
    const onClose = () => {
      if (ended || stream.readableEnded) {
        settle(resolve);
        return;
      }
      settle(() => {
        reject(new Error("stream closed before reading completed"));
      });
    };
    const onError = () => {
      settle(() => {
        reject(new Error("stream read failed"));
      });
    };

    stream.once("end", onEnd);
    stream.once("close", onClose);
    stream.once("error", onError);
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
