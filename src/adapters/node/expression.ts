import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectLoader } from "../../loaders/select.js";
import type { PreparedEnvironment } from "../../resources/types.js";
import type { WorkflowContext } from "../../runtime/context.js";
import type { ExpressionEvaluator } from "../../runtime/executor.js";

function sourceFor(lang: string, expr: string): string {
  if (lang === "typescript") return `export default function (wf: any) {\n  return (${expr});\n}\n`;
  return `export default function (wf) {\n  return (${expr});\n}\n`;
}

async function modulePath(environment: PreparedEnvironment, source: string, compiled: string): Promise<string> {
  const hash = createHash("sha256").update(JSON.stringify({
    source,
    lang: environment.language,
    compiler: environment.compiler,
  })).digest("hex");
  const filePath = join(environment.path, "cells", `${hash}.mjs`);
  try {
    await access(filePath);
    return filePath;
  } catch { /* compile into the expression environment */ }
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, compiled);
  return filePath;
}

/** Run one expression line on the workflow's Node binary. `wf` can read context and cannot change it. */
export async function evaluateExpressionLine(
  expr: string,
  wf: WorkflowContext,
  environment: PreparedEnvironment,
  scopes: readonly string[] = [],
): Promise<unknown> {
  if (!environment.executable) throw new Error("Expression environment has no Node.js binary");
  const source = sourceFor(environment.language, expr);
  let compiled: string;
  try {
    compiled = selectLoader(environment.language).compile(source, "expression");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const prefix = "Cell 'expression' failed to transpile: ";
    throw new Error(message.startsWith(prefix) ? `Expression failed to transpile: ${message.slice(prefix.length)}` : message);
  }
  const filePath = await modulePath(environment, source, compiled);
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
  constructor(private readonly environment: PreparedEnvironment) {}

  evaluate(expression: string, wf: WorkflowContext, scopes: readonly string[]): Promise<unknown> {
    return evaluateExpressionLine(expression, wf, this.environment, scopes);
  }
}
