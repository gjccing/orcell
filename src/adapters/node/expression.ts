import { spawn } from "node:child_process";
import { delimiter, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { artifactModulePath, expressionArtifact } from "../../builder/lookup.js";
import type { BuildResult } from "../../builder/types.js";
import type { PreparedEnvironment } from "../../resources/types.js";
import type { WorkflowContext } from "../../runtime/context.js";
import type { ExpressionEvaluator } from "../../runtime/executor.js";

/** Run one already built expression artifact. `wf` can read context and cannot change it. */
export async function evaluateExpressionArtifact(
  expression: string,
  wf: WorkflowContext,
  environment: PreparedEnvironment,
  build: BuildResult,
  scopes: readonly string[] = [],
): Promise<unknown> {
  if (!environment.executable) throw new Error("Expression environment has no Node.js binary");
  const artifact = expressionArtifact(build, expression, environment);
  const filePath = artifactModulePath(environment, artifact);
  const worker = fileURLToPath(new URL("../../runners/expression-worker.js", import.meta.url));
  return new Promise((resolvePromise, reject) => {
    const env = environment.executable === process.execPath
      ? process.env
      : { ...process.env, PATH: `${dirname(environment.executable)}${delimiter}${process.env.PATH ?? ""}` };
    const child = spawn(environment.executable, [worker, filePath], {
      cwd: environment.path,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env,
    });
    let control = "";
    let done = false;
    const finish = (error?: Error, value?: unknown): void => {
      if (done) return;
      done = true;
      if (error) reject(error); else resolvePromise(value);
    };
    child.stdout.on("data", (chunk: Buffer) => { process.stdout.write(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { process.stderr.write(chunk); });
    child.stdio[3]?.on("data", (chunk: Buffer) => { control += chunk.toString("utf8"); });
    child.once("error", (error) => finish(error));
    child.once("close", (exitCode, signal) => {
      if (exitCode !== 0) return finish(new Error(`Expression failed (exit=${exitCode}, signal=${signal})`));
      try {
        const parsed = JSON.parse(control) as { value?: unknown };
        finish(undefined, parsed.value);
      } catch {
        finish(new Error("Expression did not return a valid control payload"));
      }
    });
    child.stdin.on("error", (error) => finish(error));
    child.stdin.end(JSON.stringify(wf.snapshot(scopes)));
  });
}

export class NodeExpressionEvaluator implements ExpressionEvaluator {
  constructor(
    private readonly environment: PreparedEnvironment,
    private readonly build: BuildResult,
  ) {}

  evaluate(expression: string, wf: WorkflowContext, scopes: readonly string[]): Promise<unknown> {
    return evaluateExpressionArtifact(expression, wf, this.environment, this.build, scopes);
  }
}
