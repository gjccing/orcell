/** Line number from the XML parser. Column is omitted because the parser does not provide it. */
export interface SourceLocation {
  line: number;
}

/**
 * Stable node identity for artifact mapping, logging, source mapping, and editors.
 * Named nodes use the existing scope path and node name. The value does not change between parses of the same document.
 */
export interface NodeIdentity {
  /** Canonical address. Named nodes use `/scope/name`. Unnamed nodes use the enclosing scope path. */
  path: string;
  /** Enclosing scopes from the outermost. Empty at the root scope `wf`. */
  scopes: string[];
  name?: string;
  /** 0-based position among sibling nodes in the parent container. */
  index: number;
  source?: SourceLocation;
}

/** Current scopes execute in document order. Other modes can be added later. */
export type ExecutionMode = "sequential";

/** Open executor name. Current XML maps `code` and `llm`; other executors can add their own kind. */
export type ExecutorKind = string;

/** Executor-specific settings. Each executor validates the fields it needs. */
export interface ExecutorConfig {
  executor: string;
}

/** Code cells use the workflow environment. This stage has no per-cell executor settings. */
export interface CodeExecutorConfig extends ExecutorConfig {
  executor: "code";
}

export interface LlmExecutorConfig extends ExecutorConfig {
  executor: "llm";
  model: string;
  key?: string;
  maxOutputTokens?: number;
  temperature?: number;
  reasoningEffort?: string;
}

/** Structured result expected from a step. XML `output` maps here as a JSON Schema. */
export interface OutputContract {
  schema: unknown;
}

/** Extra attempts after a rejected reply or a failed call. Omitted means none. */
export interface RetryPolicy {
  retries: number;
}

export interface Step {
  type: "step";
  identity: NodeIdentity;
  name: string;
  executor: ExecutorKind;
  /** Executor payload: code source, LLM prompt, or another executor's content. Comment markers are excluded. */
  content: string;
  config: ExecutorConfig;
  output?: OutputContract;
  retry?: RetryPolicy;
  /** Per-attempt deadline in milliseconds. Omitted keeps the executor default. */
  timeout?: number;
  /** Planner metadata. It does not change execution. */
  static: boolean;
}

export interface InputNode {
  type: "input";
  identity: NodeIdentity;
  name: string;
  /** One expression line. The value may be any result, including false, 0, and objects. */
  expression: string;
}

export interface GotoNode {
  type: "goto";
  identity: NodeIdentity;
  condition: string;
  /** Same path form as `wf.getReturn`. Resolved from this node's scope. */
  target: string;
}

export interface ExitNode {
  type: "exit";
  identity: NodeIdentity;
  condition: string;
  /** `scope` ends the scope that contains this node. `all` ends the run. */
  stop: "scope" | "all";
}

/** Non-executable documentation. */
export interface DescriptionNode {
  type: "description";
  identity: NodeIdentity;
  text: string;
  static: boolean;
}

export interface Scope {
  type: "scope";
  identity: NodeIdentity;
  name: string;
  mode: ExecutionMode;
  nodes: WorkflowNode[];
}

/**
 * Nodes a workflow or scope may contain.
 * A new node type is added here and handled by the parser, semantic validator, and runtime.
 */
export type WorkflowNode = Step | InputNode | GotoNode | ExitNode | DescriptionNode | Scope;

/** Root container. Independent of XML, process, and executor instances. */
export interface Workflow {
  type: "workflow";
  identity: NodeIdentity;
  /** Language from `<workflow env>`. Omitted in XML means javascript. */
  lang: "javascript" | "typescript";
  /** Node.js runtime from `<workflow env="lang@version">`. Omitted means the Node running Orcell. */
  version?: string;
  /** JSON object of npm package names to versions, shared by the workflow. */
  dependencies?: string;
  mode: ExecutionMode;
  nodes: WorkflowNode[];
}

export function isStep(node: WorkflowNode): node is Step {
  return node.type === "step";
}

export function isScope(node: WorkflowNode): node is Scope {
  return node.type === "scope";
}
