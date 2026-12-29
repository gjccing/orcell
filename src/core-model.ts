import type { SourceLocation } from "./xml-parse.js";

export type InputDefinition = {
  name: string;
  expression?: string;
  metadata?: MetadataNode[];
  location?: SourceLocation;
};

export type OutputDefinition = {
  name?: string;
  expression: string;
  metadata?: MetadataNode[];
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
  metadata?: MetadataNode[];
  location?: SourceLocation;
};

export type ScopeNode = {
  kind: "scope";
  id?: string;
  inputs: InputDefinition[];
  children: ExecutableNode[];
  outputs: OutputDefinition[];
  metadata?: MetadataNode[];
  location?: SourceLocation;
};

export type ExecutableNode = StepNode | ScopeNode;

export type WorkflowNode = {
  kind: "workflow";
  sourcePath: string;
  inputs: InputDefinition[];
  children: ExecutableNode[];
  outputs: OutputDefinition[];
  metadata?: MetadataNode[];
  location?: SourceLocation;
};

export type MetadataContent =
  | {
      kind: "text";
      value: string;
      location?: SourceLocation;
    }
  | {
      kind: "cdata";
      value: string;
      location?: SourceLocation;
    }
  | {
      kind: "xml-comment";
      value: string;
      location?: SourceLocation;
    }
  | {
      kind: "element";
      name: string;
      location?: SourceLocation;
    };

export type DescriptionMetadata = {
  kind: "description";
  text: string;
  metadata?: CommentMetadata[];
  location?: SourceLocation;
};

export type CommentMetadata = {
  kind: "comment";
  text: string;
  type?: string;
  disabled?: boolean;
  children: MetadataNode[];
  content: MetadataContent[];
  location?: SourceLocation;
};

export type MetadataNode = DescriptionMetadata | CommentMetadata;
