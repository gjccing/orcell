import { isAbsolute, join } from "node:path";
import type { Step } from "../core/types.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { nodeKey } from "./collect.js";
import type { Artifact, BuildResult } from "./types.js";

function artifactById(build: BuildResult, id: string): Artifact {
  const artifact = build.artifacts.find((item) => item.id === id);
  if (!artifact) throw new Error(`Artifact '${id}' was not found`);
  return artifact;
}

export function codeArtifact(build: BuildResult, step: Step): Artifact {
  const binding = build.code.find((item) => item.key === nodeKey(step.identity) || item.identity.path === step.identity.path);
  if (!binding) throw new Error(`Code artifact was not found for '${step.identity.path}'`);
  return artifactById(build, binding.artifactId);
}

export function expressionArtifact(build: BuildResult, expression: string): Artifact {
  const binding = build.expressions.find((item) => item.expression === expression);
  if (!binding) throw new Error(`Expression artifact was not found: ${expression}`);
  return artifactById(build, binding.artifactId);
}

/** Resolve an artifact entry point against the prepared environment. */
export function artifactModulePath(environment: PreparedEnvironment, artifact: Artifact): string {
  if (isAbsolute(artifact.entryPoint)) {
    throw new Error(`Artifact '${artifact.id}' entry point must be relative`);
  }
  return join(environment.path, artifact.entryPoint);
}
