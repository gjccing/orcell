import type { Step } from "../core/types.js";
import type { EventPublisher } from "../events/publisher.js";
import type { WorkflowContext } from "./context.js";

export interface ExpressionCall {
  nodeId?: string;
  visitId?: string;
  attemptId?: string;
  occurrence?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  branchId?: string;
  onCandidate?: (ok: boolean) => void;
}

/** Language- and environment-neutral invocation data. Executors keep their own runtime. */
export interface InvocationContext {
  wf: WorkflowContext;
  events: EventPublisher;
  scopes: readonly string[];
  attempt: number;
  previousError?: Error;
  signal?: AbortSignal;
  timeoutMs?: number;
  nodeId?: string;
  visitId?: string;
  attemptId?: string;
  branchId?: string;
  onCandidate?: (ok: boolean) => void;
}

export interface ContextOperation {
  method: string;
  key: string;
  value?: unknown;
}

/** Executor result before the runtime commits state or records a return. */
export interface InvocationResult {
  value: unknown;
  changes?: Record<string, unknown>;
  operations?: ContextOperation[];
}

export interface Executor {
  readonly kind: string;
  validate(step: Step): void;
  execute(step: Step, context: InvocationContext): Promise<InvocationResult>;
  reportRetry?(step: Step, events: EventPublisher, attempt: number, error: Error, context: InvocationContext): Promise<void>;
}

/** Evaluates one workflow expression. The runtime does not choose a language or process model. */
export interface ExpressionEvaluator {
  evaluate(
    expression: string,
    wf: WorkflowContext,
    scopes: readonly string[],
    call?: ExpressionCall,
  ): Promise<unknown>;
}
