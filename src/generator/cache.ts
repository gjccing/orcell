import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ContainerNode, Workflow } from "../core/types.js";
import type { BuildResult } from "../builder/types.js";
import { atomicWrite } from "../resources/fs.js";
import { canonicalJson, sha256 } from "../resources/identity.js";
import { lockPath, withResourceLock } from "../resources/lock.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { workflowDir } from "../runtime/paths.js";
import { describeProgram, JavaScriptProgramGenerator, runtimeBootstrapUrl } from "./javascript.js";
import { GENERATOR_VERSION, RUNTIME_ABI_VERSION } from "./version.js";
import type { GeneratedProgram } from "./types.js";

interface ProgramBinding {
  workflowPath: string;
  environmentPath: string;
  bootstrap: string;
  artifacts: string[];
  sourceMap: GeneratedProgram["sourceMap"];
}

interface ReadyRecord {
  identity?: string;
  binding?: string;
  hash?: string;
  abi?: string;
  generator?: string;
  local?: ProgramBinding;
  sourceMap?: GeneratedProgram["sourceMap"];
}

async function fileExists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch { return false; }
}

function executionNodes(nodes: readonly ContainerNode[]): unknown[] {
  const result: unknown[] = [];
  for (const node of nodes) {
    if (node.type === "description") continue;
    if (node.type === "scope") {
      result.push({
        type: "scope",
        name: node.name,
        nodes: executionNodes(node.nodes),
        output: node.output?.expression ?? null,
        isolated: node.isolated,
        trigger: node.trigger,
        triggerConfig: node.triggerConfig,
        runs: node.runs,
        lifetime: node.lifetime ?? null,
        timeout: node.timeout ?? null,
        mode: node.mode,
        join: node.join ?? null,
        concurrency: node.concurrency,
      });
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
        timeout: node.timeout ?? null,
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
      lang: input.workflow.environment.lang,
      version: input.workflow.environment.version ?? null,
      dependencies: input.workflow.environment.dependencies ?? null,
      nodes: executionNodes(input.workflow.root.nodes),
      output: input.workflow.root.output?.expression ?? null,
      trigger: input.workflow.root.trigger,
      triggerConfig: input.workflow.root.triggerConfig,
      runs: input.workflow.root.runs,
      lifetime: input.workflow.root.lifetime ?? null,
      timeout: input.workflow.root.timeout ?? null,
      mode: input.workflow.root.mode,
      join: input.workflow.root.join ?? null,
      concurrency: input.workflow.root.concurrency,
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

export function programBinding(input: {
  workflowPath: string;
  environment: PreparedEnvironment;
  build: BuildResult;
  sourceMap: GeneratedProgram["sourceMap"];
}): ProgramBinding {
  return {
    workflowPath: input.workflowPath,
    environmentPath: input.environment.path,
    bootstrap: runtimeBootstrapUrl(),
    artifacts: input.build.artifacts.map((artifact) => artifact.entryPoint),
    sourceMap: input.sourceMap,
  };
}

export function programBindingIdentity(binding: ProgramBinding): string {
  return sha256(canonicalJson(binding));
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

function sameBinding(left: ProgramBinding, right: ProgramBinding): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

async function readValidProgram(
  path: string,
  identity: string,
  binding: ProgramBinding,
): Promise<{ source: string; sourceMap: GeneratedProgram["sourceMap"] } | null> {
  const ready = `${path}.ready.json`;
  if (!(await fileExists(path)) || !(await fileExists(ready))) return null;
  try {
    const record = JSON.parse(await readFile(ready, "utf8")) as ReadyRecord;
    const source = await readFile(path, "utf8");
    if (record.identity !== identity || record.abi !== RUNTIME_ABI_VERSION) return null;
    if (record.generator !== GENERATOR_VERSION) return null;
    if (record.hash !== sha256(source)) return null;
    if (!record.local || !sameBinding(record.local, binding)) return null;
    if (record.binding !== programBindingIdentity(binding)) return null;
    if (!Array.isArray(record.sourceMap)) return null;
    return { source, sourceMap: record.sourceMap };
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
  const described = describeProgram(input.workflow);
  const binding = programBinding({
    workflowPath: input.workflowPath,
    environment: input.environment,
    build: input.build,
    sourceMap: described.sourceMap,
  });
  const bindingId = programBindingIdentity(binding);
  const dir = join(root, "programs", identity, bindingId);
  const path = join(dir, "workflow.mjs");
  const cached = await readValidProgram(path, identity, binding);
  if (cached) {
    return {
      identity,
      source: cached.source,
      path,
      artifacts: binding.artifacts,
      sourceMap: cached.sourceMap,
    };
  }
  return withResourceLock(lockPath(root, `program-${identity}-${bindingId}`), async () => {
    const again = await readValidProgram(path, identity, binding);
    if (again) {
      return {
        identity,
        source: again.source,
        path,
        artifacts: binding.artifacts,
        sourceMap: again.sourceMap,
      };
    }
    const generated = new JavaScriptProgramGenerator().generate({ ...input, identity });
    await atomicWrite(path, generated.source);
    await checkProgram(path);
    await atomicWrite(`${path}.ready.json`, `${JSON.stringify({
      identity,
      binding: bindingId,
      hash: sha256(generated.source),
      abi: RUNTIME_ABI_VERSION,
      generator: GENERATOR_VERSION,
      local: binding,
      sourceMap: generated.sourceMap,
    })}\n`);
    const valid = await readValidProgram(path, identity, binding);
    if (!valid) throw new Error(`Generated program '${identity}' failed validation`);
    return { ...generated, path, sourceMap: valid.sourceMap };
  });
}
