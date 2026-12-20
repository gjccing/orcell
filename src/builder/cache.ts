import { access, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "../resources/fs.js";
import { canonicalJson, sha256 } from "../resources/identity.js";
import { lockPath, withResourceLock } from "../resources/lock.js";
import type { PreparedEnvironment } from "../resources/types.js";
import type { Artifact, ArtifactBuilder, ArtifactKind } from "./types.js";

interface ArtifactRecord {
  id: string;
  kind: ArtifactKind;
  contentHash: string;
  language: string;
  compiler: string | null;
  environmentIdentity: string;
}

async function fileExists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch { return false; }
}

export function artifactIdentity(input: {
  kind: ArtifactKind;
  source: string;
  language: string;
  compiler: string | null;
  compilerOptions: Record<string, unknown>;
  formatVersion: string;
  environmentIdentity: string;
}): string {
  return sha256(canonicalJson(input));
}

function artifactPaths(environment: PreparedEnvironment, id: string): { module: string; record: string; entryPoint: string } {
  return {
    module: join(environment.path, "artifacts", `${id}.mjs`),
    record: join(environment.path, "artifacts", `${id}.json`),
    entryPoint: `artifacts/${id}.mjs`,
  };
}

async function readValidArtifact(
  environment: PreparedEnvironment,
  id: string,
  kind: ArtifactKind,
  language: string,
  compiler: string | null,
): Promise<Artifact | null> {
  const paths = artifactPaths(environment, id);
  if (!(await fileExists(paths.module)) || !(await fileExists(paths.record))) return null;
  try {
    const record = JSON.parse(await readFile(paths.record, "utf8")) as ArtifactRecord;
    const content = await readFile(paths.module, "utf8");
    if (record.id !== id || record.kind !== kind || record.language !== language) return null;
    if (record.compiler !== compiler || record.environmentIdentity !== environment.resolvedIdentity) return null;
    if (record.contentHash !== sha256(content)) return null;
    return {
      id,
      kind,
      language,
      format: "esm",
      environmentIdentity: environment.resolvedIdentity,
      entryPoint: paths.entryPoint,
      contentHash: record.contentHash,
      compiler,
    };
  } catch {
    return null;
  }
}

/** Content-addressed artifact cache stored inside the prepared environment. */
export async function loadOrBuildArtifact(
  environment: PreparedEnvironment,
  builder: ArtifactBuilder,
  kind: ArtifactKind,
  source: string,
  name: string,
  cacheRoot: string,
): Promise<Artifact> {
  const compiler = builder.compilerIdentity();
  const id = artifactIdentity({
    kind,
    source,
    language: builder.language,
    compiler,
    compilerOptions: builder.compilerOptions(),
    formatVersion: builder.buildFormatVersion(),
    environmentIdentity: environment.resolvedIdentity,
  });
  const cached = await readValidArtifact(environment, id, kind, builder.language, compiler);
  if (cached) return cached;
  return withResourceLock(lockPath(cacheRoot, `artifact-${id}`), async () => {
    const again = await readValidArtifact(environment, id, kind, builder.language, compiler);
    if (again) return again;
    const compiled = builder.compile({ kind, source, name });
    const paths = artifactPaths(environment, id);
    await mkdir(join(environment.path, "artifacts"), { recursive: true });
    const contentHash = sha256(compiled);
    await atomicWrite(paths.module, compiled);
    const record: ArtifactRecord = {
      id,
      kind,
      contentHash,
      language: builder.language,
      compiler,
      environmentIdentity: environment.resolvedIdentity,
    };
    await atomicWrite(paths.record, `${JSON.stringify(record)}\n`);
    const built = await readValidArtifact(environment, id, kind, builder.language, compiler);
    if (!built) throw new Error(`Artifact '${id}' failed validation after build`);
    return built;
  });
}
