import type { Step } from "../core/types.js";
import { artifactModulePath, codeArtifact } from "../builder/lookup.js";
import type { BuildResult } from "../builder/types.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { throwIfAborted } from "../runtime/errors.js";
import type { Executor, InvocationContext, InvocationResult } from "../runtime/executor.js";
import { DEFAULT_INVOCATION_TIMEOUT_MS, WorkerManager } from "../workers/manager.js";

/** Code executor. It invokes a built artifact through the run worker and does not commit state. */
export class CodeExecutor implements Executor {
  readonly kind = "code";

  constructor(
    private readonly environment: PreparedEnvironment,
    private readonly build: BuildResult,
    private readonly workers: WorkerManager,
    private readonly timeoutMs = DEFAULT_INVOCATION_TIMEOUT_MS,
  ) {}

  validate(step: Step): void {
    if (step.executor !== "code" || step.config.executor !== "code") {
      throw new Error(`Step '${step.name}' is not a code executor`);
    }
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
      },
      timeoutMs: this.timeoutMs,
    }, context.signal);
    if (!response.ok) {
      throw new Error(response.error?.message ?? `Cell '${step.name}' failed`);
    }
    return { value: response.result, changes: response.changes, operations: response.operations };
  }
}
