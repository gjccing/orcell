import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutorError, TimeoutError, abortError, requireTimeoutMs } from "../runtime/errors.js";
import type { SubscriptionCli } from "./llm-model.js";
import { tokenUsageFromClaude, tokenUsageFromCodexStdout, tokenUsageFromCursor, type TokenUsage } from "./token-usage.js";

export interface SubscriptionResult {
  text: string;
  usage?: TokenUsage;
}

const CLI_TIMEOUT_MS = 120_000;
const TERMINATE_GRACE_MS = 2_000;
const FORCE_WAIT_MS = 2_000;
const UNIX = process.platform !== "win32";

function childRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stdioHeld(child: ChildProcess): boolean {
  return [child.stdout, child.stderr].some((stream) => Boolean(stream && !stream.destroyed && !stream.readableEnded));
}

function treeAlive(child: ChildProcess, grouped: boolean): boolean {
  if (childRunning(child)) return true;
  if (!child.pid) return false;
  if (grouped && UNIX) return groupAlive(child.pid);
  if (!UNIX) return processAlive(child.pid);
  return false;
}

/** stdio close only means the pipes ended. The process tree is gone only when no member remains. */
function treeGone(child: ChildProcess, grouped: boolean): boolean {
  if (childRunning(child) || treeAlive(child, grouped)) return false;
  if (!UNIX && child.pid) return false;
  return true;
}

function killTree(child: ChildProcess, grouped: boolean, force: boolean): void {
  const pid = child.pid;
  if (!pid) return;
  if (!UNIX) {
    const args = force ? ["/pid", String(pid), "/T", "/F"] : ["/pid", String(pid), "/T"];
    try {
      spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
    } catch { /* taskkill may be unavailable; the wait limit still applies. */ }
    return;
  }
  const signal = force ? "SIGKILL" : "SIGTERM";
  if (grouped) {
    try {
      process.kill(-pid, signal);
      return;
    } catch { /* The process group may already be gone. */ }
  }
  try { child.kill(signal); } catch { /* The process may already be gone. */ }
}

function releaseStdio(child: ChildProcess): void {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

const CLIS: Record<SubscriptionCli, { bin: string; label: string; status: string[]; login: string[]; loginCommand: string }> = {
  cursor: { bin: "agent", label: "Cursor Agent", status: ["status", "--format", "json"], login: ["login"], loginCommand: "agent login" },
  claude: { bin: "claude", label: "Claude Code", status: ["auth", "status"], login: ["auth", "login"], loginCommand: "claude auth login" },
  codex: { bin: "codex", label: "Codex", status: ["login", "status"], login: ["login"], loginCommand: "codex login" },
};

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCommand(command: string, args: string[], options: { input?: string; inherit?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stopping: Error | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    if (options.timeoutMs !== undefined) requireTimeoutMs(options.timeoutMs, `${command} timeout`);
    if (options.signal?.aborted) {
      reject(abortError(options.signal));
      return;
    }
    const grouped = UNIX && !options.inherit;
    const child = spawn(command, args, {
      stdio: options.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
      detached: grouped,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const onStdout = (chunk: string) => { stdout += chunk; };
    const onStderr = (chunk: string) => { stderr += chunk; };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (forceTimer) clearTimeout(forceTimer);
      timer = undefined;
      graceTimer = undefined;
      forceTimer = undefined;
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
    };
    const unterminated = () => childRunning(child) || treeAlive(child, grouped) || stdioHeld(child);
    const stop = (error: Error) => {
      if (stopping || settled) return;
      stopping = error;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      killTree(child, grouped, false);
      graceTimer = setTimeout(() => {
        if (settled) return;
        if (unterminated()) killTree(child, grouped, true);
        forceTimer = setTimeout(() => {
          if (settled) return;
          const stuck = unterminated();
          releaseStdio(child);
          cleanup();
          if (stuck) {
            finish(() => reject(new ExecutorError(`${command} did not terminate after SIGTERM and SIGKILL`, false)));
            return;
          }
          finish(() => reject(stopping ?? error));
        }, FORCE_WAIT_MS);
      }, TERMINATE_GRACE_MS);
    };
    const onAbort = () => {
      stop(abortError(options.signal));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        stop(new TimeoutError(`${command} timed out after ${options.timeoutMs}ms`));
      }, options.timeoutMs);
    }
    child.once("error", (error: NodeJS.ErrnoException) => {
      cleanup();
      if (error.code === "ENOENT") finish(() => reject(new Error(`Command not found: ${command}`)));
      else finish(() => reject(error));
    });
    if (!options.inherit && child.stdout && child.stderr && child.stdin) {
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", onStdout);
      child.stderr.on("data", onStderr);
      child.stdin.end(options.input ?? "");
    }
    child.once("close", (code) => {
      if (stopping) {
        if (!treeGone(child, grouped)) return;
        cleanup();
        finish(() => reject(stopping));
        return;
      }
      cleanup();
      finish(() => resolve({ code: code ?? 1, stdout, stderr }));
    });
  });
}

async function isSignedIn(cli: SubscriptionCli, signal?: AbortSignal): Promise<boolean> {
  const spec = CLIS[cli];
  const result = await runCommand(spec.bin, spec.status, { signal });
  if (cli === "cursor") {
    try {
      const body = JSON.parse(result.stdout) as { isAuthenticated?: boolean };
      if (typeof body.isAuthenticated === "boolean") return body.isAuthenticated;
    } catch { /* Status text is enough when it is not JSON. */ }
  }
  return result.code === 0;
}

async function ensureSignedIn(cli: SubscriptionCli, signal?: AbortSignal): Promise<void> {
  const spec = CLIS[cli];
  let signedIn: boolean;
  try {
    signedIn = await isSignedIn(cli, signal);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Command not found:")) {
      throw new Error(`${spec.label} is not installed. ${spec.loginCommand.split(" ")[0]} was not found on PATH.`);
    }
    throw error;
  }
  if (signedIn) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`${spec.label} is not signed in. Run \`${spec.loginCommand}\` in a terminal, then run this workflow again. A non-interactive run cannot guide login.`);
  }
  process.stderr.write(`${spec.label} is not signed in. Complete login in this terminal; the run continues after it succeeds.\n`);
  const login = await runCommand(spec.bin, spec.login, { inherit: true, signal });
  if (login.code !== 0 || !(await isSignedIn(cli, signal))) {
    throw new Error(`${spec.label} login did not finish. Run \`${spec.loginCommand}\` and try again.`);
  }
}

function promptWithSchema(prompt: string, outputSchema: unknown): string {
  if (outputSchema === undefined) return prompt;
  return `${prompt}\n\nRespond with JSON only, matching this schema:\n${JSON.stringify(outputSchema)}`;
}

async function runCursor(model: string | undefined, prompt: string, timeoutMs: number, signal?: AbortSignal): Promise<SubscriptionResult> {
  const args = ["--print", "--mode", "ask", "--trust", "--output-format", "json", "--workspace", process.cwd()];
  if (model) args.push("--model", model);
  args.push(prompt);
  const result = await runCommand("agent", args, { timeoutMs, signal });
  if (result.code !== 0) throw new Error(`Cursor Agent exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
  let body: { is_error?: boolean; result?: unknown; usage?: unknown };
  try { body = JSON.parse(result.stdout) as typeof body; }
  catch { throw new Error(`Cursor Agent returned no text: ${result.stdout.trim().slice(0, 300)}`); }
  if (body.is_error) throw new Error(`Cursor Agent failed: ${String(body.result ?? "").slice(0, 500)}`);
  if (typeof body.result !== "string") throw new Error(`Cursor Agent returned no text`);
  return { text: body.result.trim(), usage: tokenUsageFromCursor(body.usage) };
}

async function runClaude(model: string | undefined, prompt: string, outputSchema: unknown, timeoutMs: number, signal?: AbortSignal): Promise<SubscriptionResult> {
  const args = ["-p", "--tools", "", "--output-format", "json"];
  if (model) args.push("--model", model);
  if (outputSchema !== undefined) args.push("--json-schema", JSON.stringify(outputSchema));
  args.push(prompt);
  const result = await runCommand("claude", args, { timeoutMs, signal });
  if (result.code !== 0) throw new Error(`Claude Code exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
  let body: { is_error?: boolean; result?: unknown };
  try { body = JSON.parse(result.stdout) as typeof body; }
  catch { throw new Error(`Claude Code returned no text: ${result.stdout.trim().slice(0, 300)}`); }
  if (body.is_error) throw new Error(`Claude Code failed: ${String(body.result ?? "").slice(0, 500)}`);
  if (typeof body.result !== "string") throw new Error(`Claude Code returned no text`);
  return { text: body.result.trim(), usage: tokenUsageFromClaude(body) };
}

async function runCodex(model: string | undefined, prompt: string, outputSchema: unknown, timeoutMs: number, signal?: AbortSignal): Promise<SubscriptionResult> {
  const dir = await mkdtemp(join(tmpdir(), "orcell-codex-"));
  try {
    const messagePath = join(dir, "message.txt");
    const args = ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--color", "never", "--json", "-o", messagePath];
    if (model) args.push("-m", model);
    if (outputSchema !== undefined) {
      const schemaPath = join(dir, "schema.json");
      await writeFile(schemaPath, JSON.stringify(outputSchema));
      args.push("--output-schema", schemaPath);
    }
    args.push("-");
    const result = await runCommand("codex", args, { input: prompt, timeoutMs, signal });
    if (result.code !== 0) throw new Error(`Codex exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
    return { text: (await readFile(messagePath, "utf8")).trim(), usage: tokenUsageFromCodexStdout(result.stdout) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function runSubscriptionCli(
  cli: SubscriptionCli,
  model: string | undefined,
  prompt: string,
  outputSchema: unknown,
  signal?: AbortSignal,
  timeoutMs = CLI_TIMEOUT_MS,
): Promise<SubscriptionResult> {
  if (signal?.aborted) throw abortError(signal);
  await ensureSignedIn(cli, signal);
  if (cli === "cursor") return runCursor(model, promptWithSchema(prompt, outputSchema), timeoutMs, signal);
  if (cli === "claude") return runClaude(model, prompt, outputSchema, timeoutMs, signal);
  return runCodex(model, prompt, outputSchema, timeoutMs, signal);
}
