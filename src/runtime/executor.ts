import type { Step } from "../core/types.js";
import type { WorkflowContext } from "./context.js";

export interface RuntimeLogger {
  write(event: string, details?: Record<string, unknown>): Promise<void>;
}

/** Language- and environment-neutral invocation data. Executors keep their own runtime. */
export interface InvocationContext {
  wf: WorkflowContext;
  logger: RuntimeLogger;
  scopes: readonly string[];
  attempt: number;
  previousError?: Error;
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
  reportRetry?(step: Step, logger: RuntimeLogger, attempt: number, error: Error): Promise<void>;
}

/** Evaluates one workflow expression. The runtime does not choose a language or process model. */
export interface ExpressionEvaluator {
  evaluate(expression: string, wf: WorkflowContext, scopes: readonly string[]): Promise<unknown>;
}
