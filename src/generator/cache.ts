import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Workflow, WorkflowNode } from "../core/types.js";
import type { BuildResult } from "../builder/types.js";
import { atomicWrite } from "../resources/fs.js";
import { canonicalJson, sha256 } from "../resources/identity.js";
import { lockPath, withResourceLock } from "../resources/lock.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { workflowDir } from "../runtime/paths.js";
import { GENERATOR_VERSION, JavaScriptProgramGenerator, RUNTIME_ABI_VERSION } from "./javascript.js";
import type { GeneratedProgram } from "./types.js";

async function fileExists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch { return false; }
}

function executionNodes(nodes: readonly WorkflowNode[]): unknown[] {
  const result: unknown[] = [];
  for (const node of nodes) {
    if (node.type === "description") continue;
    if (node.type === "scope") {
      result.push({ type: "scope", name: node.name, nodes: executionNodes(node.nodes) });
      continue;
    }
    if (node.type === "step") {
      result.push({
        type: "step",
        path: node.identity.path,
        name: node.name,
        executor: node.executor,
        content: node.content,
        config: node.config,
        output: node.output ?? null,
        retry: node.retry ?? null,
      });
      continue;
    }
    if (node.type === "input") {
      result.push({ type: "input", path: node.identity.path, name: node.name, expression: node.expression });
      continue;
    }
    if (node.type === "goto") {
      result.push({ type: "goto", path: node.identity.path, target: node.target, condition: node.condition });
      continue;
    }
    result.push({ type: "exit", path: node.identity.path, stop: node.stop, condition: node.condition });
  }
  return result;
}

export function programIdentity(input: {
  workflow: Workflow;
  build: BuildResult;
  environment: PreparedEnvironment;
}): string {
  return sha256(canonicalJson({
    workflow: {
      lang: input.workflow.lang,
      version: input.workflow.version ?? null,
      dependencies: input.workflow.dependencies ?? null,
      nodes: executionNodes(input.workflow.nodes),
    },
    artifacts: input.build.artifacts.map((artifact) => ({
      id: artifact.id,
      kind: artifact.kind,
      entryPoint: artifact.entryPoint,
      contentHash: artifact.contentHash,
    })),
    environmentIdentity: input.environment.resolvedIdentity,
    generatorVersion: GENERATOR_VERSION,
    runtimeAbi: RUNTIME_ABI_VERSION,
  }));
}

function checkProgram(path: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--check", path], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(stderr.trim() || `Generated program syntax check failed with exit ${code}`));
    });
  });
}

async function readValidProgram(path: string, identity: string): Promise<string | null> {
  const ready = `${path}.ready.json`;
  if (!(await fileExists(path)) || !(await fileExists(ready))) return null;
  try {
    const record = JSON.parse(await readFile(ready, "utf8")) as { identity?: string; hash?: string; abi?: string };
    const source = await readFile(path, "utf8");
    if (record.identity !== identity || record.abi !== RUNTIME_ABI_VERSION) return null;
    if (record.hash !== sha256(source)) return null;
    await checkProgram(path);
    return source;
  } catch {
    return null;
  }
}

export async function loadOrGenerateProgram(input: {
  workflow: Workflow;
  build: BuildResult;
  environment: PreparedEnvironment;
  workflowPath: string;
  version: string | null;
  cacheRoot?: string;
}): Promise<GeneratedProgram & { path: string }> {
  const root = input.cacheRoot ?? workflowDir();
  const identity = programIdentity(input);
  const dir = join(root, "programs", identity);
  const path = join(dir, "workflow.mjs");
  const cached = await readValidProgram(path, identity);
  if (cached) {
    return { identity, source: cached, path, artifacts: input.build.artifacts.map((item) => item.entryPoint), sourceMap: [] };
  }
  return withResourceLock(lockPath(root, `program-${identity}`), async () => {
    const again = await readValidProgram(path, identity);
    if (again) {
      return { identity, source: again, path, artifacts: input.build.artifacts.map((item) => item.entryPoint), sourceMap: [] };
    }
    const generated = new JavaScriptProgramGenerator().generate(input);
    generated.identity = identity;
    await atomicWrite(path, generated.source);
    await atomicWrite(`${path}.ready.json`, `${JSON.stringify({
      identity,
      hash: sha256(generated.source),
      abi: RUNTIME_ABI_VERSION,
      generator: GENERATOR_VERSION,
    })}\n`);
    const valid = await readValidProgram(path, identity);
    if (!valid) throw new Error(`Generated program '${identity}' failed validation`);
    return { ...generated, path };
  });
}
