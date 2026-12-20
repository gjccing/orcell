import { spawn } from "node:child_process";
import { delimiter, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Step } from "../core/types.js";
import type { WorkflowContext } from "../core/context.js";
import type { RunLogger } from "../core/logger.js";
import { compileCell, type PreparedEnvironment } from "../loaders/environment.js";

interface CodeResult {
  value?: unknown;
  changes?: Record<string, unknown>;
  operations?: { method: string; key: string; value?: unknown }[];
}

const CODE_TIMEOUT_MS = 120_000;

/** Execute one cell in an ephemeral process. The workflow environment is already prepared. */
export async function runCodeCell(
  step: Step,
  wf: WorkflowContext,
  environment: PreparedEnvironment,
  logger: RunLogger,
  timeoutMs = CODE_TIMEOUT_MS,
): Promise<unknown> {
  if (step.executor !== "code") throw new Error(`Step '${step.name}' is not a code executor`);
  const scopes = step.identity.scopes;
  const modulePath = await compileCell(step.content, step.name, environment);
  await logger.write("environment", { cell: step.name, hash: environment.hash, path: environment.path });
  const worker = fileURLToPath(new URL("./code-worker.js", import.meta.url));

  const result = await new Promise<CodeResult>((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ORCELL_CWD: process.cwd() };
    if (environment.execPath !== process.execPath) {
      env.PATH = `${dirname(environment.execPath)}${delimiter}${process.env.PATH ?? ""}`;
    }
    const child = spawn(environment.execPath, [worker, modulePath], {
      cwd: environment.path,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env,
    });
    let control = "";
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, value?: CodeResult): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error); else resolvePromise(value ?? {});
    };
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`Cell '${step.name}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      void logger.write("stdout", { cell: step.name, text: chunk.toString("utf8") });
    });
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      void logger.write("stderr", { cell: step.name, text: chunk.toString("utf8") });
    });
    child.stdio[3]?.on("data", (chunk: Buffer) => { control += chunk.toString("utf8"); });
    child.once("error", (error) => finish(error));
    child.once("close", (exitCode, signal) => {
      if (exitCode !== 0) return finish(new Error(`Cell '${step.name}' failed (exit=${exitCode}, signal=${signal})`));
      try { finish(undefined, JSON.parse(control) as CodeResult); }
      catch { finish(new Error(`Cell '${step.name}' did not return a valid control payload`)); }
    });
    child.stdin.on("error", (error) => finish(error));
    child.stdin.end(JSON.stringify(wf.snapshot(scopes)));
  });
  // No partial state updates when worker fails. This doesn't roll back external side effects.
  wf.commit(result.changes ?? {}, scopes);
  for (const op of result.operations ?? []) await logger.write("context", { cell: step.name, ...op });
  await logger.write("return", { cell: step.name, value: result.value });
  return result.value;
}
