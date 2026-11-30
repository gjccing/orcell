export interface CodeCell {
  kind: "code";
  name: string;
  lang: string;
  source: string;
  version?: string;
  dependencies?: string;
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
}

export type ExecutableCell = CodeCell | LlmCell;

export interface GotoStep {
  kind: "goto";
  condition: string;
  target: string;
}

export type WorkflowStep = ExecutableCell | GotoStep;

export interface Workflow {
  /** Expression language. Omitted in XML means javascript. */
  lang: "javascript" | "typescript";
  /** Expression Node.js runtime. Omitted means the Node running Orcell. */
  version?: string;
  cells: WorkflowStep[];
}
