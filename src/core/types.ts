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

/** Sequential containers run in document order. Parallel containers run direct children as branches. */
export type ExecutionMode = "sequential" | "parallel";

/** Join policy for a parallel container. Omitted sequential containers have no join. */
export type JoinMode = "all" | "race";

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

/** Container return expression. XML `<output>` maps here. This is not a step JSON Schema. */
export interface OutputNode {
  type: "output";
  identity: NodeIdentity;
  /** One expression line. The value may be any result except undefined, including false, 0, null, and "". */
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

/**
 * Shared static structure of the root container and every nested container.
 * It holds identity, child nodes, document order, and path information. It does not hold runtime state.
 */
export interface ContainerDefinition {
  identity: NodeIdentity;
  mode: ExecutionMode;
  /** Present when `mode` is `parallel`. Default is `all`. */
  join?: JoinMode;
  nodes: ContainerNode[];
  /** At most one container return expression. It is not scheduled as a sequential node. */
  output?: OutputNode;
  /** Trigger provider name. Workflow defaults to `cli`. Nested containers default to `immediate`. */
  trigger: string;
  /** Provider-specific JSON object. Empty when omitted. */
  triggerConfig: Record<string, unknown>;
  /** Maximum instances this container may start. `unlimited` has no numeric cap. */
  runs: number | "unlimited";
  /** Whole-activation lifetime in milliseconds. Omitted means unlimited. */
  lifetime?: number;
  /** Per-instance timeout in milliseconds. Omitted means unlimited. */
  timeout?: number;
  /** Maximum instances this activation may run at once. Omitted means 1. */
  concurrency: number;
}

/** Nested container. XML `<scope name>` maps here. The name is one path segment. */
export interface NestedContainer extends ContainerDefinition {
  type: "scope";
  name: string;
  /** When true, this container owns an independent Workflow Context boundary. */
  isolated: boolean;
}

/** Root container. XML `<workflow>` maps here. It has no scope name. */
export interface RootContainer extends ContainerDefinition {
  type: "workflow";
}

export type Container = RootContainer | NestedContainer;

/**
 * Nodes a container may contain.
 * A new node type is added here and handled by the parser, semantic validator, and runtime.
 */
export type ContainerNode = Step | InputNode | GotoNode | ExitNode | DescriptionNode | NestedContainer;

/**
 * Workflow-level execution environment. Nested containers inherit this declaration.
 * Resource resolution reads this object; it is not part of the container tree.
 */
export interface EnvironmentConfiguration {
  /** Language from `<workflow env>`. Omitted in XML means javascript. */
  lang: "javascript" | "typescript";
  /** Node.js runtime from `<workflow env="lang@version">`. Omitted means the Node running Orcell. */
  version?: string;
  /** JSON object of npm package names to versions, shared by the workflow. */
  dependencies?: string;
}

/**
 * Loaded workflow. Environment configuration stays separate from the root container.
 * Independent of XML, process, and executor instances.
 */
export interface Workflow {
  environment: EnvironmentConfiguration;
  root: RootContainer;
}
