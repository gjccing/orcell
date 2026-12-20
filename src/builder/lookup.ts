import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Step } from "../core/types.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { nodeKey } from "./collect.js";
import type { Artifact, ArtifactKind, BuildResult } from "./types.js";

function artifactById(build: BuildResult, id: string, kind: ArtifactKind, environmentIdentity: string): Artifact {
  const artifact = build.artifacts.find((item) => item.id === id);
  if (!artifact) throw new Error(`Artifact '${id}' was not found`);
  if (artifact.kind !== kind) throw new Error(`Artifact '${id}' is not a ${kind} artifact`);
  if (artifact.environmentIdentity !== environmentIdentity) {
    throw new Error(`Artifact '${id}' does not match the prepared environment`);
  }
  return artifact;
}

export function codeArtifact(build: BuildResult, step: Step, environment: PreparedEnvironment): Artifact {
  const binding = build.code.find((item) => item.key === nodeKey(step.identity) || item.identity.path === step.identity.path);
  if (!binding) throw new Error(`Code artifact was not found for '${step.identity.path}'`);
  return artifactById(build, binding.artifactId, "code", environment.resolvedIdentity);
}

export function expressionArtifact(build: BuildResult, expression: string, environment: PreparedEnvironment): Artifact {
  const binding = build.expressions.find((item) => item.expression === expression);
  if (!binding) throw new Error(`Expression artifact was not found: ${expression}`);
  return artifactById(build, binding.artifactId, "expression", environment.resolvedIdentity);
}

/** Resolve an artifact entry point against the prepared environment. */
export function artifactModulePath(environment: PreparedEnvironment, artifact: Artifact): string {
  if (artifact.environmentIdentity !== environment.resolvedIdentity) {
    throw new Error(`Artifact '${artifact.id}' does not match the prepared environment`);
  }
  if (isAbsolute(artifact.entryPoint)) {
    throw new Error(`Artifact '${artifact.id}' entry point must be relative`);
  }
  if (artifact.entryPoint.split(/[\\/]/).includes("..")) {
    throw new Error(`Artifact '${artifact.id}' entry point escapes the artifact root`);
  }
  const root = resolve(environment.path);
  const resolved = resolve(root, artifact.entryPoint);
  const fromRoot = relative(root, resolved);
  if (fromRoot.startsWith(`..${sep}`) || fromRoot === ".." || isAbsolute(fromRoot)) {
    throw new Error(`Artifact '${artifact.id}' entry point escapes the artifact root`);
  }
  return resolved;
}
