export interface GeneratedProgram {
  identity: string;
  source: string;
  path?: string;
  artifacts: string[];
  sourceMap: { path: string; line?: number; pc: number }[];
}

export interface ProgramGenerator {
  readonly target: string;
  readonly version: string;
  generate(input: {
    workflow: import("../core/types.js").Workflow;
    build: import("../builder/types.js").BuildResult;
    environment: import("../resources/types.js").PreparedEnvironment;
    workflowPath: string;
    version: string | null;
  }): GeneratedProgram;
}
