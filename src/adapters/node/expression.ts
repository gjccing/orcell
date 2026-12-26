import { artifactModulePath, expressionArtifact } from "../../builder/lookup.js";
import type { BuildResult } from "../../builder/types.js";
import type { PreparedEnvironment } from "../../resources/types.js";
import type { WorkflowContext } from "../../runtime/context.js";
import type { ExpressionCall, ExpressionEvaluator } from "../../runtime/executor.js";
import { requireTimeoutMs } from "../../runtime/errors.js";
import { cloneRuntimeValue } from "../../json.js";
import { replayStateReads } from "../../runtime/operations.js";
import { DEFAULT_INVOCATION_TIMEOUT_MS, WorkerManager } from "../../workers/manager.js";

/** Evaluate one built expression artifact through the run worker. `wf` stays read-only. */
export class NodeExpressionEvaluator implements ExpressionEvaluator {
  constructor(
    private readonly environment: PreparedEnvironment,
    private readonly build: BuildResult,
    private readonly workers: WorkerManager,
    private readonly timeoutMs = DEFAULT_INVOCATION_TIMEOUT_MS,
    private readonly signal?: AbortSignal,
  ) {}

  async evaluate(
    expression: string,
    wf: WorkflowContext,
    scopes: readonly string[],
    call?: ExpressionCall,
  ): Promise<unknown> {
    if (!this.environment.executable) throw new Error("Expression environment has no Node.js binary");
    const artifact = expressionArtifact(this.build, expression, this.environment);
    const filePath = artifactModulePath(this.environment, artifact);
    const response = await this.workers.invoke({
      artifact: { id: artifact.id, kind: "expression", path: filePath },
      kind: "expression",
      snapshot: wf.snapshot(scopes),
      identity: {
        kind: "expression",
        name: expression,
        scopes: [...scopes],
        nodeId: call?.nodeId,
        visitId: call?.visitId,
        attemptId: call?.attemptId,
        occurrence: call?.occurrence,
        ...(call?.branchId ? { branchId: call.branchId } : {}),
      },
      timeoutMs: requireTimeoutMs(call?.timeoutMs ?? this.timeoutMs, "Expression timeout"),
    }, call?.signal ?? this.signal, call?.onCandidate);
    if (!response.ok) throw new Error(response.error?.message ?? "Expression failed");
    replayStateReads(wf, response.operations, scopes, false);
    return cloneRuntimeValue(response.result, "Expression result");
  }
}
