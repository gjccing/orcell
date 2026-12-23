import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NodeArtifactBuilder } from "./adapters/node/artifacts.js";
import { buildWorkflow } from "./builder/builder.js";
import type { Artifact } from "./builder/types.js";
import { replayRunEvents } from "./events/replay.js";
import type { RunSnapshot } from "./events/projector.js";
import { loadOrGenerateProgram } from "./generator/cache.js";
import { RUNTIME_ABI_VERSION } from "./generator/version.js";
import type { GeneratedProgram } from "./generator/types.js";
import { EnvironmentManager } from "./resources/manager.js";
import { resolveResources } from "./resources/resolver.js";
import { CancelledError, isCancelled } from "./runtime/errors.js";
import type { RunOptions } from "./runtime/bootstrap.js";
import { loadWorkflow, validateWorkflow as validateSource } from "./xml/workflow.js";
import type { TriggerRegistry } from "./triggers/registry.js";

export type { RunHandle, RunOptions } from "./runtime/bootstrap.js";
export type { RunSnapshot } from "./events/projector.js";

export type ApplicationErrorKind = "validation" | "resource" | "build" | "execution" | "cancelled";

export class ApplicationError extends Error {
  readonly kind: ApplicationErrorKind;

  constructor(kind: ApplicationErrorKind, message: string) {
    super(message);
    this.name = "ApplicationError";
    this.kind = kind;
  }
}

/** Local generated program. It does not contain a runtime, worker, executor, or live context. */
export interface BuildProduct {
  programIdentity: string;
  programPath: string;
  environmentIdentity: string;
  artifacts: Artifact[];
  sourceMap: GeneratedProgram["sourceMap"];
  runtimeAbi: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function wrap(kind: ApplicationErrorKind, error: unknown): ApplicationError {
  if (error instanceof ApplicationError) return error;
  if (isCancelled(error)) return new ApplicationError("cancelled", messageOf(error) || new CancelledError().message);
  return new ApplicationError(kind, messageOf(error));
}

/** Validate XML, XSD, and semantic rules. Does not prepare, build, or execute. */
export async function validateWorkflow(path: string, registry?: TriggerRegistry): Promise<void> {
  try {
    await validateSource(resolve(path), registry);
  } catch (error) {
    throw wrap("validation", error);
  }
}

/** Load, resolve, prepare, build, and generate. Returns a local build product. */
export async function buildWorkflowFile(path: string, registry?: TriggerRegistry): Promise<BuildProduct> {
  const workflowPath = resolve(path);
  let workflow;
  try {
    workflow = await loadWorkflow(workflowPath, registry);
  } catch (error) {
    throw wrap("validation", error);
  }
  let environment;
  let requirements;
  try {
    requirements = resolveResources(workflow.environment);
    environment = await new EnvironmentManager().prepare(requirements);
  } catch (error) {
    throw wrap("resource", error);
  }
  try {
    const build = await buildWorkflow(workflow, environment, new NodeArtifactBuilder(environment));
    const program = await loadOrGenerateProgram({
      workflow,
      build,
      environment,
      workflowPath,
      version: requirements.version,
    });
    return {
      programIdentity: program.identity,
      programPath: program.path,
      environmentIdentity: environment.resolvedIdentity,
      artifacts: build.artifacts,
      sourceMap: program.sourceMap,
      runtimeAbi: RUNTIME_ABI_VERSION,
    };
  } catch (error) {
    throw wrap("build", error);
  }
}

/** Load a generated program, run it, and return the last cell result. */
export async function executeBuiltProgram(
  program: BuildProduct,
  args: readonly string[] = [],
  options: RunOptions = {},
): Promise<unknown> {
  try {
    await access(program.programPath);
  } catch {
    throw new ApplicationError("execution", `Generated program '${program.programPath}' is missing`);
  }
  if (program.runtimeAbi !== RUNTIME_ABI_VERSION) {
    throw new ApplicationError("execution", `Generated program runtime ABI '${program.runtimeAbi}' is incompatible with '${RUNTIME_ABI_VERSION}'`);
  }
  try {
    const module = await import(pathToFileURL(program.programPath).href) as {
      execute(args?: readonly string[], options?: RunOptions): Promise<unknown>;
    };
    if (typeof module.execute !== "function") {
      throw new Error(`Generated program '${program.programPath}' does not export execute`);
    }
    return await module.execute(args, options);
  } catch (error) {
    throw wrap(isCancelled(error) ? "cancelled" : "execution", error);
  }
}

/** Build a workflow file, then execute the generated program. */
export async function runWorkflow(
  path: string,
  args: readonly string[] = [],
  options: RunOptions = {},
): Promise<unknown> {
  const product = await buildWorkflowFile(path, options.triggers);
  return executeBuiltProgram(product, args, options);
}

/** Replay an execution log into a run snapshot. Does not execute or rebuild. */
export async function readRunStatus(logPath: string): Promise<RunSnapshot> {
  try {
    return await replayRunEvents(resolve(logPath));
  } catch (error) {
    throw wrap("execution", error);
  }
}
