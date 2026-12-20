import { spawn } from "node:child_process";
import { delimiter, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Step } from "../core/types.js";
import { artifactModulePath, codeArtifact } from "../builder/lookup.js";
import type { BuildResult } from "../builder/types.js";
import type { PreparedEnvironment } from "../resources/types.js";
import type { Executor, InvocationContext, InvocationResult } from "../runtime/executor.js";

interface CodeResult {
  value?: unknown;
  changes?: Record<string, unknown>;
  operations?: { method: string; key: string; value?: unknown }[];
}

const CODE_TIMEOUT_MS = 120_000;

/** Code executor. The worker still runs in a fresh process; state is returned, not committed. */
export class CodeExecutor implements Executor {
  readonly kind = "code";

  constructor(
    private readonly environment: PreparedEnvironment,
    private readonly build: BuildResult,
    private readonly timeoutMs = CODE_TIMEOUT_MS,
  ) {}

  validate(step: Step): void {
    if (step.executor !== "code" || step.config.executor !== "code") {
      throw new Error(`Step '${step.name}' is not a code executor`);
    }
  }

  async execute(step: Step, context: InvocationContext): Promise<InvocationResult> {
    this.validate(step);
    const scopes = context.scopes;
    const modulePath = artifactModulePath(this.environment, codeArtifact(this.build, step, this.environment));
    await context.logger.write("environment", { cell: step.name, hash: this.environment.requirementsIdentity, path: this.environment.path });
    const worker = fileURLToPath(new URL("../runners/code-worker.js", import.meta.url));

    const result = await new Promise<CodeResult>((resolvePromise, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env, ORCELL_CWD: process.cwd() };
      if (this.environment.executable !== process.execPath) {
        env.PATH = `${dirname(this.environment.executable)}${delimiter}${process.env.PATH ?? ""}`;
      }
      const child = spawn(this.environment.executable, [worker, modulePath], {
        cwd: this.environment.path,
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
        finish(new Error(`Cell '${step.name}' timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        process.stdout.write(chunk);
        void context.logger.write("stdout", { cell: step.name, text: chunk.toString("utf8") });
      });
      child.stderr.on("data", (chunk: Buffer) => {
        process.stderr.write(chunk);
        void context.logger.write("stderr", { cell: step.name, text: chunk.toString("utf8") });
      });
      child.stdio[3]?.on("data", (chunk: Buffer) => { control += chunk.toString("utf8"); });
      child.once("error", (error) => finish(error));
      child.once("close", (exitCode, signal) => {
        if (exitCode !== 0) return finish(new Error(`Cell '${step.name}' failed (exit=${exitCode}, signal=${signal})`));
        try { finish(undefined, JSON.parse(control) as CodeResult); }
        catch { finish(new Error(`Cell '${step.name}' did not return a valid control payload`)); }
      });
      child.stdin.on("error", (error) => finish(error));
      child.stdin.end(JSON.stringify(context.wf.snapshot(scopes)));
    });
    return { value: result.value, changes: result.changes, operations: result.operations };
  }
}
