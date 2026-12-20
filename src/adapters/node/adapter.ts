import { spawn } from "node:child_process";
import { access, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { sha256 } from "../../resources/identity.js";
import type { DependencyLock, ProvisionedRuntime, ResourceRequirements } from "../../resources/types.js";
import type { LanguageAdapter } from "../contract.js";
import { jsLoader } from "../../loaders/js.js";
import { tsLoader } from "../../loaders/ts.js";
import { workflowDir } from "../../runtime/paths.js";
import { nodeExecutable } from "./runtime.js";

const LANGUAGES = new Set(["javascript", "typescript"]);

function fileExists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

function runNpm(cwd: string, nodeExec: string, command: "install" | "ci"): Promise<void> {
  const bundled = nodeExec !== process.execPath;
  const npmCli = process.platform === "win32"
    ? join(dirname(nodeExec), "node_modules", "npm", "bin", "npm-cli.js")
    : join(dirname(nodeExec), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const binary = bundled ? nodeExec : (process.platform === "win32" ? "npm.cmd" : "npm");
  const args = bundled
    ? [npmCli, command, "--no-audit", "--no-fund", "--package-lock=true"]
    : [command, "--no-audit", "--no-fund", "--package-lock=true"];
  const env = bundled
    ? { ...process.env, PATH: `${dirname(nodeExec)}${delimiter}${process.env.PATH ?? ""}` }
    : process.env;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, args, {
      cwd, env, stdio: ["ignore", "inherit", "inherit"], shell: !bundled && process.platform === "win32",
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`npm ${command} failed (code=${code}, signal=${signal}) in '${cwd}'`));
    });
  });
}

/** One Node.js adapter for both JavaScript and TypeScript. */
export class NodeAdapter implements LanguageAdapter {
  readonly id = "node";

  constructor(private readonly cacheRoot = workflowDir()) {}

  supports(language: string): boolean {
    return LANGUAGES.has(language);
  }

  resolveRuntimeVersion(requested: string | null): string {
    if (!requested) return process.versions.node;
    if (!/^\d+\.\d+\.\d+$/.test(requested)) {
      throw new Error(`Workflow has an invalid Node.js version '${requested}' (expected major.minor.patch)`);
    }
    return requested;
  }

  normalizeDependencies(raw?: string): Record<string, string> {
    if (raw === undefined) return {};
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { throw new Error("@dependencies must be a JSON object mapping package names to versions"); }
    if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
      throw new Error("@dependencies must be a JSON object mapping package names to versions");
    }
    const result: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [name, spec] of Object.entries(parsed)) {
      if (!/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) {
        throw new Error(`Invalid npm package name '${name}'`);
      }
      if (typeof spec !== "string" || !spec.trim()) throw new Error(`Invalid version for dependency '${name}'`);
      result[name] = spec.trim();
    }
    return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
  }

  toolchain(language: string): Record<string, string> {
    if (language === "typescript" && tsLoader.compiler) return { compiler: tsLoader.compiler };
    return {};
  }

  installSettings(): Record<string, string> {
    return { packageManager: "npm" };
  }

  lockFileName(): string {
    return "package-lock.json";
  }

  async provisionRuntime(requirements: ResourceRequirements): Promise<ProvisionedRuntime> {
    const version = requirements.resolvedRuntime.slice(requirements.runtime.length + 1);
    return { name: "node", version, executable: await nodeExecutable(version, this.cacheRoot) };
  }

  async installDependencies(
    requirements: ResourceRequirements,
    environmentDir: string,
    runtime: ProvisionedRuntime,
    existingLock?: string,
  ): Promise<DependencyLock> {
    const manifest = {
      name: `orcell-env-${requirements.identity.slice(0, 16)}`,
      version: "0.0.0",
      private: true,
      type: "module",
      dependencies: requirements.dependencies,
    };
    await writeFile(join(environmentDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    if (Object.keys(requirements.dependencies).length === 0) return { content: "", hash: sha256("") };
    if (existingLock !== undefined) {
      await writeFile(join(environmentDir, "package-lock.json"), existingLock);
      await runNpm(environmentDir, runtime.executable, "ci");
    } else {
      await runNpm(environmentDir, runtime.executable, "install");
    }
    const lockFile = join(environmentDir, "package-lock.json");
    if (!(await fileExists(lockFile))) throw new Error(`Environment '${requirements.identity}' did not produce a package-lock.json`);
    const content = await readFile(lockFile, "utf8");
    return { content, hash: sha256(content) };
  }

  async readLock(environmentDir: string, requirements: ResourceRequirements): Promise<DependencyLock> {
    if (Object.keys(requirements.dependencies).length === 0) return { content: "", hash: sha256("") };
    const content = await readFile(join(environmentDir, "package-lock.json"), "utf8");
    return { content, hash: sha256(content) };
  }

  async validateEnvironment(environmentDir: string, requirements: ResourceRequirements): Promise<boolean> {
    if (!(await fileExists(join(environmentDir, "package.json")))) return false;
    if (Object.keys(requirements.dependencies).length === 0) return true;
    return (await fileExists(join(environmentDir, "package-lock.json"))) && (await fileExists(join(environmentDir, "node_modules")));
  }
}

export function compilerFor(language: string): string | null {
  if (language === "javascript") return jsLoader.compiler;
  if (language === "typescript") return tsLoader.compiler;
  return null;
}
