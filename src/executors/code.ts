import type { Step } from "../core/types.js";
import { artifactModulePath, codeArtifact } from "../builder/lookup.js";
import type { BuildResult } from "../builder/types.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { DEFAULT_STEP_TIMEOUT_MS, requireTimeoutMs, throwIfAborted } from "../runtime/errors.js";
import type { Executor, InvocationContext, InvocationResult } from "../runtime/executor.js";
import { WorkerManager } from "../workers/manager.js";
import { validateCodeStep } from "./validate.js";

/** Code executor. It invokes a built artifact through the run worker and does not commit state. */
export class CodeExecutor implements Executor {
  readonly kind = "code";

  constructor(
    private readonly environment: PreparedEnvironment,
    private readonly build: BuildResult,
    private readonly workers: WorkerManager,
  ) {}

  validate(step: Step): void {
    validateCodeStep(step);
  }

  async execute(step: Step, context: InvocationContext): Promise<InvocationResult> {
    this.validate(step);
    throwIfAborted(context.signal);
    const artifact = codeArtifact(this.build, step, this.environment);
    const modulePath = artifactModulePath(this.environment, artifact);
    await context.events.publish({
      type: "environment",
      nodeId: context.nodeId,
      visitId: context.visitId,
      attemptId: context.attemptId,
      artifactId: artifact.id,
      payload: {
        cell: step.name,
        hash: this.environment.requirementsIdentity,
        path: this.environment.path,
      },
    });
    const response = await this.workers.invoke({
      artifact: { id: artifact.id, kind: "code", path: modulePath },
      kind: "code",
      snapshot: context.wf.snapshot(context.scopes),
      identity: {
        kind: "code",
        name: step.name,
        scopes: [...context.scopes],
        attempt: context.attempt,
        nodeId: context.nodeId,
        visitId: context.visitId,
        attemptId: context.attemptId,
        runId: context.events.runId,
        ...(context.branchId ? { branchId: context.branchId } : {}),
      },
      timeoutMs: requireTimeoutMs(context.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS, `Step '${step.name}' timeout`),
    }, context.signal, context.onCandidate);
    if (!response.ok) {
      throw new Error(response.error?.message ?? `Cell '${step.name}' failed`);
    }
    return { value: response.result, changes: response.changes, operations: response.operations };
  }
}
