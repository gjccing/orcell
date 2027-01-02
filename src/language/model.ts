import { isAbsolute } from "node:path";
import type { SourceLocation, XmlChild } from "./xml.js";

export type InputDefinition = {
  name: string;
  schema?: string;
  expression?: string;
  metadata?: MetadataNode[];
  location?: SourceLocation;
};

export type OutputDefinition = {
  name?: string;
  schema?: string;
  expression: string;
  metadata?: MetadataNode[];
  location?: SourceLocation;
};

export function isWorkflowReference(src: string): boolean {
  if (/^file:/i.test(src)) {
    const url = URL.parse(src);
    if (!url) return false;
    try {
      return decodeURIComponent(url.pathname).endsWith(".xml");
    } catch {
      return url.pathname.endsWith(".xml");
    }
  }
  return src.endsWith(".xml") && (isAbsolute(src) || /^\.{1,2}[\\/]/.test(src));
}

export type StepSource = {
  kind: "external";
  src: string;
  export?: string;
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

export type ExternalScopeNode = Omit<StepNode, "kind" | "source"> & {
  kind: "scope";
  source: { kind: "workflow"; src: string };
};

export type ExecutableNode = StepNode | ScopeNode | ExternalScopeNode;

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

export type EnabledCommentMetadata = {
  kind: "comment";
  text: string;
  type?: string;
  disabled?: false;
  children: MetadataNode[];
  content: MetadataContent[];
  location?: SourceLocation;
};

export type DisabledCommentMetadata = {
  kind: "comment";
  text: string;
  type?: string;
  disabled: true;
  children: MetadataNode[];
  content: XmlChild[];
  location?: SourceLocation;
};

export type CommentMetadata = EnabledCommentMetadata | DisabledCommentMetadata;

export type MetadataNode = DescriptionMetadata | CommentMetadata;
