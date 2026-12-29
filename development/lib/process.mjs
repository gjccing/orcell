import { spawn } from "node:child_process";

export const OUTPUT_LIMIT_BYTES = 1_048_576;
export const STOP_GRACE_MS = 2_000;

const managedChildren = new Set();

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

export function registerManagedChild(child) {
  const record = {
    child,
    pgid: typeof child?.pid === "number" ? child.pid : null,
  };
  managedChildren.add(record);
  child.once?.("exit", () => {
    void refreshManagedChild(record);
  });
  return record;
}

export function unregisterManagedChild(child) {
  for (const record of managedChildren) {
    if (record.child === child) {
      managedChildren.delete(record);
    }
  }
}

export async function hasRunningManagedChildren() {
  for (const record of [...managedChildren]) {
    const state = processGroupState(record);
    if (state !== "stopped") {
      return true;
    }
    managedChildren.delete(record);
  }
  return false;
}

export function processGroupState(record) {
  const child = record.child;
  const parentRunning =
    child.exitCode === null && child.signalCode === null;
  if (process.platform === "win32" || record.pgid === null) {
    if (parentRunning) {
      return "running";
    }
    return "unknown";
  }
  try {
    process.kill(-record.pgid, 0);
    return "running";
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ESRCH") {
      return parentRunning ? "running" : "stopped";
    }
    if (error && typeof error === "object" && error.code === "EPERM") {
      return "running";
    }
    return "unknown";
  }
}

export async function runProcess({
  executable,
  args,
  cwd,
  prompt,
  signal,
  outputLimit = OUTPUT_LIMIT_BYTES,
  capture = null,
  managed = true,
  onStdout = null,
  onStderr = null,
  env = process.env,
}) {
  throwIfAborted(signal);

  const child = spawn(executable, args, {
    cwd,
    env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  const managedRecord = managed ? registerManagedChild(child) : {
    child,
    pgid: typeof child.pid === "number" ? child.pid : null,
  };

  const stdout = collectBounded(child.stdout, outputLimit, onStdout);
  const stderr = collectBounded(child.stderr, outputLimit, onStderr);
  const startedAt = Date.now();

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
    if (stopping) {
      return;
    }
    stopping = true;
    killProcessGroup(child, managedRecord, "SIGTERM");
    const killTimer = setTimeout(() => {
      if (processGroupState(managedRecord) !== "stopped") {
        killProcessGroup(child, managedRecord, "SIGKILL");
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

  const snapshot = (exitCode = null) => ({
    stdout: stdout.text,
    stderr: stderr.text,
    exitCode,
    truncated: stdout.overflow || stderr.overflow,
    startedAt,
    endedAt: Date.now(),
    childStopped: processGroupState(managedRecord) === "stopped",
  });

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
    if (processGroupState(managedRecord) !== "stopped") {
      stopChild();
      await waitForProcessGroup(managedRecord, STOP_GRACE_MS * 2);
    }

    const captured = snapshot(outcome.code);
    if (capture !== null && typeof capture === "object") {
      Object.assign(capture, captured);
    }

    if (signal.aborted) {
      throw signal.reason;
    }

    if (spawnError) {
      return processFailure("spawn_failed", captured);
    }

    if (!captured.childStopped) {
      return processFailure("descendants_running", captured);
    }

    if (!streamsOk) {
      return processFailure("stream_error", captured);
    }

    if (stdinFailed) {
      return processFailure("stdin_error", captured);
    }

    if (stdout.overflow || stderr.overflow) {
      return processFailure("output_limit", captured);
    }

    if (outcome.exitSignal) {
      return processFailure("abnormal_termination", captured);
    }

    return {
      ok: true,
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode: outcome.code,
      truncated: false,
      childStopped: true,
      startedAt: captured.startedAt,
      endedAt: captured.endedAt,
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    child.stdin?.off("error", onStdinError);
    child.stdin?.removeAllListeners();
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
    child.removeAllListeners();
    if (
      managed &&
      (child.pid === undefined || processGroupState(managedRecord) === "stopped")
    ) {
      unregisterManagedChild(child);
    }
  }
}

export function collectBounded(stream, limit, onChunk = null) {
  const chunks = [];
  let captured = 0;
  let total = 0;
  let overflow = false;
  let writes = Promise.resolve();
  let writeError = null;
  writes.catch(() => {});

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
    if (typeof onChunk === "function") {
      writes = writes.then(async () => {
        const result = await onChunk(buffer);
        if (result && result.ok === false) {
          throw new Error(result.reason ?? "audit_write_failed");
        }
      });
      writes = writes.catch((error) => {
        writeError = error;
      });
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
      settle(() => {
        writes.then(() => {
          if (writeError !== null) {
            reject(writeError);
            return;
          }
          resolve();
        }, reject);
      });
    };
    const onClose = () => {
      if (ended || stream.readableEnded) {
        settle(() => {
          writes.then(() => {
            if (writeError !== null) {
              reject(writeError);
              return;
            }
            resolve();
          }, reject);
        });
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

function processFailure(detail, captured) {
  return {
    ...unknownFailure(detail),
    stdout: captured.stdout,
    stderr: captured.stderr,
    exitCode: captured.exitCode,
    truncated: captured.truncated,
    childStopped: captured.childStopped,
    startedAt: captured.startedAt,
    endedAt: captured.endedAt,
  };
}

async function refreshManagedChild(record) {
  if (processGroupState(record) === "stopped") {
    managedChildren.delete(record);
  }
}

async function waitForProcessGroup(managed, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (processGroupState(managed) === "stopped") {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return processGroupState(managed) === "stopped";
}

function killProcessGroup(child, managed, signal) {
  const pgid = managed?.pgid ?? child.pid;
  try {
    if (process.platform !== "win32" && pgid) {
      process.kill(-pgid, signal);
      return;
    }
  } catch {
    // Fall through to killing the direct child.
  }
  try {
    child.kill(signal);
  } catch {
    // The process may already have exited.
  }
}
