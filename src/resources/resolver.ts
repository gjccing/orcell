import type { EnvironmentConfiguration } from "../core/types.js";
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
  environment: EnvironmentConfiguration,
  adapters: AdapterRegistry = createDefaultAdapters(),
): ResourceRequirements {
  const adapter = adapters.forLanguage(environment.lang);
  const version = environment.version?.trim() || null;
  const resolvedVersion = adapter.resolveRuntimeVersion(version);
  const dependencies = adapter.normalizeDependencies(environment.dependencies);
  const toolchain = adapter.toolchain(environment.lang);
  const resolvedRuntime = `${adapter.id}@${resolvedVersion}`;
  const identity = requirementsIdentity({
    adapter: adapter.id,
    resolvedRuntime,
    platform: process.platform,
    architecture: process.arch,
    dependencies,
  });
  return {
    language: environment.lang,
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
