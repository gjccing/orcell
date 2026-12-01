export interface CodeCell {
  kind: "code";
  name: string;
  lang: string;
  source: string;
  version?: string;
  dependencies?: string;
  /** Enclosing scopes from the outermost. Absent at the root scope `wf`. Returns are `/outer/inner/name`. */
  scopes?: string[];
}

export interface LlmCell {
  kind: "llm";
  name: string;
  model: string;
  key?: string;
  prompt: string;
  outputSchema?: unknown;
  maxOutputTokens?: number;
  temperature?: number;
  reasoningEffort?: string;
  /** Extra model calls after a rejected reply or a failed call. Omitted means none. */
  retry?: number;
  /** Enclosing scopes from the outermost. Absent at the root scope `wf`. Returns are `/outer/inner/name`. */
  scopes?: string[];
}

export type ExecutableCell = CodeCell | LlmCell;

export interface GotoStep {
  kind: "goto";
  condition: string;
  /** Same path form as `wf.getReturn`. Resolved from this step's scope. */
  target: string;
  /** Scope that contains the goto. Empty at the root scope `wf`. */
  scopes: string[];
}

export interface ExitStep {
  kind: "exit";
  condition: string;
  /** `scope` ends the scope that contains this step. `all` ends the run. */
  stop: "scope" | "all";
  /** Scope that contains this step. Empty at the root scope `wf`. */
  scopes: string[];
}

export interface InputStep {
  kind: "input";
  name: string;
  /** One expression line. The value may be any result, including false, 0, and objects. */
  expression: string;
  /** Scope that contains this input. Empty at the root scope `wf`. */
  scopes: string[];
}

export type WorkflowStep = ExecutableCell | GotoStep | ExitStep | InputStep;

export interface Workflow {
  /** Expression language. Omitted in XML means javascript. */
  lang: "javascript" | "typescript";
  /** Expression Node.js runtime. Omitted means the Node running Orcell. */
  version?: string;
  cells: WorkflowStep[];
}
