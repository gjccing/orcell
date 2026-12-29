import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { STOP_GRACE_MS, throwIfAborted } from "./process.mjs";

export const ORCELL_DEVELOPMENT_CHECKS = [
  { executable: "pnpm", args: ["install", "--frozen-lockfile"] },
  { executable: "pnpm", args: ["run", "typecheck"] },
  { executable: "pnpm", args: ["run", "build"] },
  { executable: "pnpm", args: ["test"] },
];

export async function runVerification(request, signal) {
  throwIfAborted(signal);
  if (!Array.isArray(request.commands) || request.commands.length === 0) {
    return { ok: false, reason: "invalid_commands", results: [] };
  }
  await mkdir(request.logDirectory, { recursive: true });

  const results = [];
  for (const [index, command] of request.commands.entries()) {
    throwIfAborted(signal);
    const started = Date.now();
    const stdoutRef = join(request.logDirectory, `${index + 1}.stdout.log`);
    const stderrRef = join(request.logDirectory, `${index + 1}.stderr.log`);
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
    };
    results.push(result);
    if (ran.status !== "passed") {
      return {
        ok: false,
        reason: ran.status === "cancelled" ? "cancelled" : "check_failed",
        results,
      };
    }
  }

  return { ok: true, results };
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
    await writeFile(stdoutRef, "");
    await writeFile(stderrRef, "invalid command\n");
    return { exitCode: null, status: "failed", truncated: false };
  }

  const child = spawn(command.executable, command.args ?? [], {
    cwd,
    env: process.env,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const stdoutChunks = [];
  const stderrChunks = [];
  child.stdout.on("data", (chunk) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  child.stderr.on("data", (chunk) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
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
  };

  const onAbort = () => {
    stopChild();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    const outcome = await new Promise((resolve) => {
      child.once("error", () => {
        resolve({ code: null, signal: null, spawnFailed: true });
      });
      child.once("close", (code, exitSignal) => {
        resolve({ code, signal: exitSignal, spawnFailed: false });
      });
    });

    let truncated = false;
    try {
      await writeFile(stdoutRef, Buffer.concat(stdoutChunks));
      await writeFile(stderrRef, Buffer.concat(stderrChunks));
    } catch {
      truncated = true;
    }

    if (signal.aborted) {
      return { exitCode: outcome.code, status: "cancelled", truncated };
    }
    if (outcome.spawnFailed || outcome.signal) {
      return { exitCode: outcome.code, status: "failed", truncated };
    }
    return {
      exitCode: outcome.code,
      status: outcome.code === 0 ? "passed" : "failed",
      truncated,
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
    child.removeAllListeners();
  }
}
