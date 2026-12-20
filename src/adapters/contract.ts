import type { DependencyLock, ProvisionedRuntime, ResourceRequirements } from "../resources/types.js";

/** Language-specific resource realization. The environment manager does not branch on language. */
export interface LanguageAdapter {
  readonly id: string;
  supports(language: string): boolean;
  resolveRuntimeVersion(requested: string | null): string;
  normalizeDependencies(raw?: string): Record<string, string>;
  toolchain(language: string): Record<string, string>;
  /** Settings that affect how dependencies are installed, independent of source language. */
  installSettings(): Record<string, string>;
  /** Filename of the dependency lock inside an environment and the lock store. */
  lockFileName(): string;
  provisionRuntime(requirements: ResourceRequirements): Promise<ProvisionedRuntime>;
  installDependencies(
    requirements: ResourceRequirements,
    environmentDir: string,
    runtime: ProvisionedRuntime,
    existingLock?: string,
  ): Promise<DependencyLock>;
  readLock(environmentDir: string, requirements: ResourceRequirements): Promise<DependencyLock>;
  validateEnvironment(environmentDir: string, requirements: ResourceRequirements): Promise<boolean>;
}
