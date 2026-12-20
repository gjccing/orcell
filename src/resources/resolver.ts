import type { Workflow } from "../core/types.js";
import { AdapterRegistry } from "../adapters/registry.js";
import { NodeAdapter } from "../adapters/node/adapter.js";
import { workflowDir } from "../runtime/paths.js";
import { requirementsIdentity } from "./identity.js";
import type { ResourceRequirements } from "./types.js";

export function createDefaultAdapters(cacheRoot = workflowDir()): AdapterRegistry {
  const adapters = new AdapterRegistry();
  adapters.register(new NodeAdapter(cacheRoot));
  return adapters;
}

/** Parse workflow language, runtime, and dependencies. Does not install or download anything. */
export function resolveResources(
  workflow: Pick<Workflow, "lang" | "version" | "dependencies">,
  adapters: AdapterRegistry = createDefaultAdapters(),
): ResourceRequirements {
  const adapter = adapters.forLanguage(workflow.lang);
  const version = workflow.version?.trim() || null;
  const resolvedVersion = adapter.resolveRuntimeVersion(version);
  const dependencies = adapter.normalizeDependencies(workflow.dependencies);
  const toolchain = adapter.toolchain(workflow.lang);
  const resolvedRuntime = `${adapter.id}@${resolvedVersion}`;
  const identity = requirementsIdentity({
    adapter: adapter.id,
    resolvedRuntime,
    platform: process.platform,
    architecture: process.arch,
    dependencies,
  });
  return {
    language: workflow.lang,
    adapter: adapter.id,
    runtime: adapter.id,
    version,
    resolvedRuntime,
    platform: process.platform,
    architecture: process.arch,
    dependencies,
    toolchain,
    identity,
  };
}
