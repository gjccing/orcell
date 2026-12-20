import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { LanguageAdapter } from "../adapters/contract.js";
import { workflowDir } from "../runtime/paths.js";
import { atomicWrite } from "./fs.js";
import { resolvedIdentity, sha256 } from "./identity.js";
import { lockPath, withResourceLock } from "./lock.js";
import { createDefaultAdapters } from "./resolver.js";
import type { DependencyLock, PreparedEnvironment, ReadyRecord, ResourceRequirements } from "./types.js";

async function fileExists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch { return false; }
}

async function readText(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); }
  catch { return undefined; }
}

/** Prepares one reusable environment from resolved resource requirements. */
export class EnvironmentManager {
  private readonly adapters: AdapterRegistry;
  private readonly root: string;

  constructor(adapters?: AdapterRegistry, root = workflowDir()) {
    this.root = root;
    this.adapters = adapters ?? createDefaultAdapters(root);
  }

  async prepare(requirements: ResourceRequirements): Promise<PreparedEnvironment> {
    const adapter = this.adapters.resolve(requirements.adapter);
    const reused = await this.tryReuse(adapter, requirements);
    if (reused) return reused;
    return withResourceLock(lockPath(this.root, `env-${requirements.identity}`), async () => {
      const again = await this.tryReuse(adapter, requirements);
      if (again) return again;
      return this.build(adapter, requirements);
    });
  }

  private environmentDir(requirements: ResourceRequirements): string {
    return join(this.root, "environments", requirements.identity);
  }

  private lockStore(adapter: LanguageAdapter, requirements: ResourceRequirements): string {
    return join(this.root, "dependency-locks", requirements.identity, adapter.lockFileName());
  }

  private expectedResolvedIdentity(
    adapter: LanguageAdapter,
    requirements: ResourceRequirements,
    runtimeVersion: string,
    lockHash: string,
  ): string {
    return resolvedIdentity({
      adapter: adapter.id,
      runtimeVersion,
      platform: requirements.platform,
      architecture: requirements.architecture,
      lockHash,
      toolchain: adapter.installSettings(),
    });
  }

  private async tryReuse(adapter: LanguageAdapter, requirements: ResourceRequirements): Promise<PreparedEnvironment | null> {
    const dir = this.environmentDir(requirements);
    const readyText = await readText(join(dir, ".ready.json"));
    if (!readyText) return null;
    let ready: ReadyRecord;
    try { ready = JSON.parse(readyText) as ReadyRecord; }
    catch { return null; }
    if (ready.requirementsIdentity !== requirements.identity) return null;
    if (!(await adapter.validateEnvironment(dir, requirements))) return null;
    let lock: DependencyLock;
    try { lock = await adapter.readLock(dir, requirements); }
    catch { return null; }
    if (lock.hash !== ready.lockHash) return null;
    const stored = await readText(this.lockStore(adapter, requirements));
    if (stored !== undefined && sha256(stored) !== lock.hash) return null;
    const runtime = await adapter.provisionRuntime(requirements);
    if (runtime.version !== ready.runtimeVersion) return null;
    const expected = this.expectedResolvedIdentity(adapter, requirements, runtime.version, lock.hash);
    if (ready.resolvedIdentity !== expected) return null;
    return this.prepared(requirements, dir, ready.resolvedIdentity, runtime.version, runtime.executable);
  }

  private async existingLock(adapter: LanguageAdapter, requirements: ResourceRequirements): Promise<string | undefined> {
    if (Object.keys(requirements.dependencies).length === 0) return undefined;
    const stored = await readText(this.lockStore(adapter, requirements));
    if (stored !== undefined) return stored;
    return readText(join(this.environmentDir(requirements), adapter.lockFileName()));
  }

  private async build(adapter: LanguageAdapter, requirements: ResourceRequirements): Promise<PreparedEnvironment> {
    const staging = join(this.root, "staging", `${requirements.identity}-${process.pid}-${randomBytes(6).toString("hex")}`);
    await mkdir(staging, { recursive: true });
    try {
      const runtime = await adapter.provisionRuntime(requirements);
      const previousLock = await this.existingLock(adapter, requirements);
      const lock = await adapter.installDependencies(requirements, staging, runtime, previousLock);
      if (previousLock !== undefined && lock.content !== previousLock) {
        throw new Error(`Dependency lock for '${requirements.identity}' changed during install`);
      }
      if (!(await adapter.validateEnvironment(staging, requirements))) {
        throw new Error(`Environment '${requirements.identity}' failed validation`);
      }
      const resolved = this.expectedResolvedIdentity(adapter, requirements, runtime.version, lock.hash);
      const ready: ReadyRecord = {
        requirementsIdentity: requirements.identity,
        resolvedIdentity: resolved,
        runtimeVersion: runtime.version,
        lockHash: lock.hash,
        createdAt: new Date().toISOString(),
      };
      await atomicWrite(join(staging, ".ready.json"), `${JSON.stringify(ready)}\n`);
      if (Object.keys(requirements.dependencies).length > 0) {
        const store = this.lockStore(adapter, requirements);
        if (!(await fileExists(store))) await atomicWrite(store, lock.content);
      }
      await this.publish(this.environmentDir(requirements), staging);
      return this.prepared(requirements, this.environmentDir(requirements), resolved, runtime.version, runtime.executable);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  private async publish(destination: string, staging: string): Promise<void> {
    await mkdir(join(this.root, "environments"), { recursive: true });
    const trash = `${destination}.replacing-${process.pid}`;
    const hadDestination = await fileExists(destination);
    if (hadDestination) await rename(destination, trash);
    try {
      await rename(staging, destination);
    } catch (error) {
      if (hadDestination) await rename(trash, destination).catch(() => undefined);
      throw error;
    }
    if (hadDestination) await rm(trash, { recursive: true, force: true });
  }

  private prepared(
    requirements: ResourceRequirements,
    path: string,
    resolved: string,
    runtimeVersion: string,
    executable: string,
  ): PreparedEnvironment {
    return {
      requirementsIdentity: requirements.identity,
      resolvedIdentity: resolved,
      path,
      language: requirements.language,
      runtime: requirements.runtime,
      runtimeVersion,
      executable,
      compiler: requirements.toolchain.compiler ?? null,
    };
  }
}
