import { artifactModulePath, expressionArtifact } from "../../builder/lookup.js";
import type { BuildResult } from "../../builder/types.js";
import type { PreparedEnvironment } from "../../resources/types.js";
import type { WorkflowContext } from "../../runtime/context.js";
import type { ExpressionEvaluator } from "../../runtime/executor.js";
import { DEFAULT_INVOCATION_TIMEOUT_MS, WorkerManager } from "../../workers/manager.js";

/** Evaluate one built expression artifact through the run worker. `wf` stays read-only. */
export class NodeExpressionEvaluator implements ExpressionEvaluator {
  constructor(
    private readonly environment: PreparedEnvironment,
    private readonly build: BuildResult,
    private readonly workers: WorkerManager,
    private readonly timeoutMs = DEFAULT_INVOCATION_TIMEOUT_MS,
  ) {}

  async evaluate(expression: string, wf: WorkflowContext, scopes: readonly string[]): Promise<unknown> {
    if (!this.environment.executable) throw new Error("Expression environment has no Node.js binary");
    const artifact = expressionArtifact(this.build, expression, this.environment);
    const filePath = artifactModulePath(this.environment, artifact);
    const response = await this.workers.invoke({
      artifact: { id: artifact.id, kind: "expression", path: filePath },
      kind: "expression",
      snapshot: wf.snapshot(scopes),
      identity: { kind: "expression", name: expression, scopes: [...scopes] },
      timeoutMs: this.timeoutMs,
    });
    if (!response.ok) throw new Error(response.error?.message ?? "Expression failed");
    return response.result;
  }
}
