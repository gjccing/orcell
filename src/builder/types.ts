import type { NodeIdentity } from "../core/types.js";

export type ArtifactKind = "code" | "expression";

/** Language-neutral compiled unit. Paths are relative to the artifact root. */
export interface Artifact {
  id: string;
  kind: ArtifactKind;
  language: string;
  format: string;
  environmentIdentity: string;
  entryPoint: string;
  contentHash: string;
  compiler: string | null;
}

export interface CodeArtifactBinding {
  key: string;
  identity: NodeIdentity;
  artifactId: string;
}

export interface ExpressionArtifactBinding {
  key: string;
  identity: NodeIdentity;
  role: "input" | "goto" | "exit" | "prompt" | "output";
  expression: string;
  index?: number;
  artifactId: string;
}

/** Serializable build output. Workflow structure stays in the Workflow Model. */
export interface BuildResult {
  environmentIdentity: string;
  artifacts: Artifact[];
  code: CodeArtifactBinding[];
  expressions: ExpressionArtifactBinding[];
}

export interface ArtifactCompileInput {
  kind: ArtifactKind;
  source: string;
  name: string;
}

export type ArtifactContent = string | Uint8Array;

/** Language-specific artifact production. The workflow builder does not compile source itself. */
export interface ArtifactBuilder {
  readonly language: string;
  readonly format: string;
  fileExtension(): string;
  contentKind(): "text" | "binary";
  compilerIdentity(): string | null;
  compilerOptions(): Record<string, unknown>;
  buildFormatVersion(): string;
  compile(input: ArtifactCompileInput): ArtifactContent;
  validateArtifact(path: string): Promise<void>;
}
