/** Declared resource needs for one workflow. Identity is repeatable for the same declaration. */
export interface ResourceRequirements {
  language: string;
  adapter: string;
  runtime: string;
  version: string | null;
  resolvedRuntime: string;
  platform: string;
  architecture: string;
  dependencies: Record<string, string>;
  toolchain: Record<string, string>;
  identity: string;
}

export interface ProvisionedRuntime {
  name: string;
  version: string;
  executable: string;
}

export interface DependencyLock {
  content: string;
  hash: string;
}

/** Materialized environment shared by every step in a workflow run. */
export interface PreparedEnvironment {
  requirementsIdentity: string;
  resolvedIdentity: string;
  path: string;
  language: string;
  runtime: string;
  runtimeVersion: string;
  executable: string;
  compiler: string | null;
}

export interface ReadyRecord {
  requirementsIdentity: string;
  resolvedIdentity: string;
  runtimeVersion: string;
  lockHash: string;
  createdAt: string;
}
