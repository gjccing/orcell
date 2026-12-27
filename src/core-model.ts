import type { SourceLocation } from "./xml-parse.js";

export type InputDefinition = {
  name: string;
  expression?: string;
  location?: SourceLocation;
};

export type OutputDefinition = {
  name?: string;
  expression: string;
  location?: SourceLocation;
};

export type StepSource =
  | {
      kind: "inline";
      code: string;
    }
  | {
      kind: "external";
      src: string;
    };

export type StepNode = {
  kind: "step";
  id?: string;
  inputs: InputDefinition[];
  source: StepSource;
  location?: SourceLocation;
};

export type ScopeNode = {
  kind: "scope";
  id?: string;
  inputs: InputDefinition[];
  children: ExecutableNode[];
  outputs: OutputDefinition[];
  location?: SourceLocation;
};

export type ExecutableNode = StepNode | ScopeNode;

export type WorkflowNode = {
  kind: "workflow";
  sourcePath: string;
  inputs: InputDefinition[];
  children: ExecutableNode[];
  outputs: OutputDefinition[];
  location?: SourceLocation;
};
