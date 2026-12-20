import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "../resources/fs.js";
import { canonicalJson, sha256 } from "../resources/identity.js";
import { lockPath, withResourceLock } from "../resources/lock.js";
import type { PreparedEnvironment } from "../resources/types.js";
import type { Artifact, ArtifactBuilder, ArtifactContent, ArtifactKind } from "./types.js";

interface ArtifactRecord {
  id: string;
  kind: ArtifactKind;
  format: string;
  entryPoint: string;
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

function artifactPaths(environment: PreparedEnvironment, builder: ArtifactBuilder, id: string): {
  file: string;
  record: string;
  entryPoint: string;
} {
  const extension = builder.fileExtension();
  return {
    file: join(environment.path, "artifacts", `${id}${extension}`),
    record: join(environment.path, "artifacts", `${id}.json`),
    entryPoint: `artifacts/${id}${extension}`,
  };
}

async function readContent(path: string, kind: "text" | "binary"): Promise<ArtifactContent> {
  return kind === "binary" ? await readFile(path) : await readFile(path, "utf8");
}

async function readValidArtifact(
  environment: PreparedEnvironment,
  builder: ArtifactBuilder,
  id: string,
  kind: ArtifactKind,
): Promise<Artifact | null> {
  const paths = artifactPaths(environment, builder, id);
  if (!(await fileExists(paths.file)) || !(await fileExists(paths.record))) return null;
  try {
    const record = JSON.parse(await readFile(paths.record, "utf8")) as ArtifactRecord;
    const content = await readContent(paths.file, builder.contentKind());
    if (record.id !== id || record.kind !== kind || record.language !== builder.language) return null;
    if (record.format !== builder.format || record.entryPoint !== paths.entryPoint) return null;
    if (record.compiler !== builder.compilerIdentity() || record.environmentIdentity !== environment.resolvedIdentity) return null;
    if (record.contentHash !== sha256(content)) return null;
    await builder.validateArtifact(paths.file);
    return {
      id,
      kind,
      language: builder.language,
      format: builder.format,
      environmentIdentity: environment.resolvedIdentity,
      entryPoint: paths.entryPoint,
      contentHash: record.contentHash,
      compiler: builder.compilerIdentity(),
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
  const cached = await readValidArtifact(environment, builder, id, kind);
  if (cached) return cached;
  return withResourceLock(lockPath(cacheRoot, `artifact-${id}`), async () => {
    const again = await readValidArtifact(environment, builder, id, kind);
    if (again) return again;
    const compiled = builder.compile({ kind, source, name });
    const paths = artifactPaths(environment, builder, id);
    await mkdir(join(environment.path, "artifacts"), { recursive: true });
    const staging = `${paths.file}.${process.pid}.${randomBytes(6).toString("hex")}${builder.fileExtension()}`;
    try {
      await writeFile(staging, compiled);
      await builder.validateArtifact(staging);
      await rename(staging, paths.file);
    } catch (error) {
      await rm(staging, { force: true });
      throw error;
    }
    const contentHash = sha256(compiled);
    const record: ArtifactRecord = {
      id,
      kind,
      format: builder.format,
      entryPoint: paths.entryPoint,
      contentHash,
      language: builder.language,
      compiler,
      environmentIdentity: environment.resolvedIdentity,
    };
    await atomicWrite(paths.record, `${JSON.stringify(record)}\n`);
    const built = await readValidArtifact(environment, builder, id, kind);
    if (!built) throw new Error(`Artifact '${id}' failed validation after build`);
    return built;
  });
}
