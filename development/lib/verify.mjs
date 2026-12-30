import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { fingerprintWorkspace, inspectGit } from "./git-workspace.mjs";
import {
  OUTPUT_LIMIT_BYTES,
  STOP_GRACE_MS,
  hasRunningManagedChildren,
  processGroupState,
  registerManagedChild,
  throwIfAborted,
  unregisterManagedChild,
} from "./process.mjs";

export const ORCELL_DEVELOPMENT_CHECKS = [
  { executable: "pnpm", args: ["install", "--frozen-lockfile"] },
  { executable: "pnpm", args: ["run", "typecheck"] },
  { executable: "pnpm", args: ["run", "build"] },
  { executable: "pnpm", args: ["test"] },
];

export async function runVerification(request, signal) {
  const results = [];
  try {
    return await runVerificationInner(request, signal, results);
  } catch (error) {
    if (signal.aborted) {
      return {
        ok: false,
        reason: "cancelled",
        results,
        childStopped: !(await hasRunningManagedChildren()),
      };
    }
    throw error;
  }
}

async function runVerificationInner(request, signal, results) {
  throwIfAborted(signal);
  if (await hasRunningManagedChildren()) {
    return {
      ok: false,
      reason: "children_running",
      results: [],
      childStopped: false,
    };
  }
  if (!Array.isArray(request.commands) || request.commands.length === 0) {
    return { ok: false, reason: "invalid_commands", results: [] };
  }

  const bindGit = request.bindGit !== false;
  const before = bindGit
    ? await fingerprintWorkspace(request.cwd, signal)
    : null;
  const inspection = bindGit
    ? await inspectGit({ cwd: request.cwd }, signal)
    : null;
  const logId = `${Date.now()}-${randomBytes(8).toString("hex")}`;
  const logDirectory = join(request.logDirectory, logId);
  await mkdir(request.logDirectory, { recursive: true });
  await mkdir(logDirectory, { recursive: false });

  for (const [index, command] of request.commands.entries()) {
    throwIfAborted(signal);
    const started = Date.now();
    const stdoutRef = join(logDirectory, `${index + 1}.stdout.log`);
    const stderrRef = join(logDirectory, `${index + 1}.stderr.log`);
    const ran = await runLoggedCommand({
      command,
      cwd: request.cwd,
      stdoutRef,
      stderrRef,
      signal,
    });
    const result = {
      command: formatCommand(command),
      exitCode: ran.exitCode,
      durationMs: Date.now() - started,
      status: ran.status,
      stdoutRef,
      stderrRef,
      truncated: ran.truncated,
      logIncomplete: ran.logIncomplete,
      childStopped: ran.childStopped,
    };
    results.push(result);
    if (ran.status !== "passed") {
      return {
        ok: false,
        reason:
          ran.status === "cancelled"
            ? "cancelled"
            : ran.logIncomplete
              ? "log_failed"
              : "check_failed",
        results,
        logId,
        childStopped: ran.childStopped,
      };
    }
    if (ran.truncated) {
      return {
        ok: false,
        reason: "truncated",
        results,
        logId,
        childStopped: ran.childStopped,
      };
    }
  }

  const after = bindGit
    ? await fingerprintWorkspace(request.cwd, signal)
    : null;
  if (before !== null && after.fingerprint !== before.fingerprint) {
    return {
      ok: false,
      reason: "content_changed",
      results,
      logId,
    };
  }

  return {
    ok: true,
    results,
    logId,
    evidence:
      after === null || inspection === null
        ? null
        : {
            workspace: inspection.canonicalRoot,
            branch: inspection.branch,
            headSha: inspection.headSha,
            contentFingerprint: after.fingerprint,
            indexTree: after.indexTree,
            passed: true,
            failed: 0,
            logRefs: results.flatMap((result) => [
              result.stdoutRef,
              result.stderrRef,
            ]),
          },
  };
}

export async function captureVerificationEvidence(request, signal) {
  return runVerification(request, signal);
}

export function verificationEnvironment(env = process.env) {
  return Object.fromEntries(["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP",
    "SystemRoot", "SYSTEMROOT", "COMSPEC", "LANG", "LC_ALL", "XDG_RUNTIME_DIR"]
    .filter(key => typeof env[key] === "string").map(key => [key, env[key]]));
}

function formatCommand(command) {
  return [command.executable, ...(command.args ?? [])].join(" ");
}

async function runLoggedCommand({ command, cwd, stdoutRef, stderrRef, signal }) {
  if (
    command === null ||
    typeof command !== "object" ||
    typeof command.executable !== "string" ||
    command.executable.trim() === "" ||
    (command.args !== undefined && !Array.isArray(command.args))
  ) {
    return {
      exitCode: null,
      status: "failed",
      truncated: false,
      logIncomplete: true,
      childStopped: true,
    };
  }

  let stdoutHandle;
  let stderrHandle;
  try {
    stdoutHandle = await open(stdoutRef, "wx", 0o600);
    stderrHandle = await open(stderrRef, "wx", 0o600);
  } catch {
    return {
      exitCode: null,
      status: "failed",
      truncated: false,
      logIncomplete: true,
      childStopped: true,
    };
  }

  const child = spawn(command.executable, command.args ?? [], {
    cwd,
    env: verificationEnvironment(),
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  const managed = registerManagedChild(child);

  let truncated = false;
  let logIncomplete = false;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutQueue = Promise.resolve();
  let stderrQueue = Promise.resolve();

  const writeChunk = async (handle, chunk, current) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (current >= OUTPUT_LIMIT_BYTES) {
      truncated = true;
      return current;
    }
    const take = Math.min(buffer.length, OUTPUT_LIMIT_BYTES - current);
    if (take < buffer.length) {
      truncated = true;
    }
    try {
      await handle.write(buffer.subarray(0, take));
    } catch {
      logIncomplete = true;
    }
    return current + take;
  };

  const stdoutDone = pump(child.stdout, (chunk) => {
    stdoutQueue = stdoutQueue.then(async () => {
      stdoutBytes = await writeChunk(stdoutHandle, chunk, stdoutBytes);
    });
    return stdoutQueue;
  });
  const stderrDone = pump(child.stderr, (chunk) => {
    stderrQueue = stderrQueue.then(async () => {
      stderrBytes = await writeChunk(stderrHandle, chunk, stderrBytes);
    });
    return stderrQueue;
  });

  let stopping = false;
  const stopChild = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    killTree(child, managed, "SIGTERM");
    const killTimer = setTimeout(() => {
      if (processGroupState(managed) !== "stopped") {
        killTree(child, managed, "SIGKILL");
      }
    }, STOP_GRACE_MS);
    killTimer.unref?.();
  };

  const onAbort = () => {
    stopChild();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    stopChild();
  }

  try {
    const outcome = await waitForChild(child, managed, signal, STOP_GRACE_MS * 2);
    if (outcome.spawnFailed) {
      unregisterManagedChild(child);
    } else if (processGroupState(managed) !== "stopped") {
      stopChild();
      await waitForProcessGroup(managed, STOP_GRACE_MS * 2);
    }
    await Promise.allSettled([stdoutDone, stderrDone, stdoutQueue, stderrQueue]);
    try {
      await stdoutHandle.close();
      await stderrHandle.close();
    } catch {
      logIncomplete = true;
    }

    const groupState = outcome.spawnFailed ? "stopped" : processGroupState(managed);
    const childStopped = groupState === "stopped";
    if (!childStopped || outcome.timedOut) {
      return {
        exitCode: outcome.code,
        status: "failed",
        truncated,
        logIncomplete: true,
        childStopped: false,
      };
    }
    if (signal.aborted) {
      return {
        exitCode: outcome.code,
        status: "cancelled",
        truncated,
        logIncomplete,
        childStopped,
      };
    }
    if (outcome.leftoverGroup) {
      return {
        exitCode: outcome.code,
        status: "failed",
        truncated,
        logIncomplete,
        childStopped,
      };
    }
    if (logIncomplete) {
      return {
        exitCode: outcome.code,
        status: "failed",
        truncated,
        logIncomplete,
        childStopped,
      };
    }
    if (outcome.spawnFailed || outcome.signal) {
      return {
        exitCode: outcome.code,
        status: "failed",
        truncated,
        logIncomplete,
        childStopped,
      };
    }
    return {
      exitCode: outcome.code,
      status: outcome.code === 0 ? "passed" : "failed",
      truncated,
      logIncomplete,
      childStopped,
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (child.pid === undefined || processGroupState(managed) === "stopped") {
      unregisterManagedChild(child);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
    }
  }
}

function waitForChild(child, managed, signal, stopTimeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let stopTimer = null;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (stopTimer !== null) {
        clearTimeout(stopTimer);
      }
      resolve(value);
    };
    child.once("error", () => {
      finish({
        code: null,
        signal: null,
        spawnFailed: true,
        timedOut: false,
        leftoverGroup: false,
      });
    });
    child.once("close", (code, exitSignal) => {
      void waitForProcessGroup(managed, 250).then((stopped) => {
        finish({
          code,
          signal: exitSignal,
          spawnFailed: false,
          timedOut: false,
          leftoverGroup: !stopped,
        });
      });
    });
    const armStopTimeout = () => {
      if (stopTimer !== null) {
        return;
      }
      stopTimer = setTimeout(() => {
        if (processGroupState(managed) !== "stopped") {
          finish({
            code: child.exitCode,
            signal: child.signalCode,
            spawnFailed: false,
            timedOut: true,
            leftoverGroup: true,
          });
        }
      }, stopTimeoutMs);
      stopTimer.unref?.();
    };
    if (signal.aborted) {
      armStopTimeout();
    } else {
      signal.addEventListener("abort", armStopTimeout, { once: true });
    }
  });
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

function pump(stream, onChunk) {
  return new Promise((resolve, reject) => {
    if (stream === null) {
      resolve();
      return;
    }
    stream.on("data", (chunk) => {
      Promise.resolve(onChunk(chunk)).catch(reject);
    });
    stream.once("end", resolve);
    stream.once("error", () => {
      resolve();
    });
  });
}

function killTree(child, managed, signal) {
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
