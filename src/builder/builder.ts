import type { Workflow } from "../core/types.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { workflowDir } from "../runtime/paths.js";
import { loadOrBuildArtifact } from "./cache.js";
import { collectBuildUnits, nodeKey } from "./collect.js";
import type { Artifact, ArtifactBuilder, BuildResult, CodeArtifactBinding, ExpressionArtifactBinding } from "./types.js";

function locationSuffix(identity: { source?: { line: number } }): string {
  return identity.source ? ` line ${identity.source.line}` : "";
}

function buildError(name: string, identity: { path: string; source?: { line: number } }, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${name} (${identity.path}${locationSuffix(identity)}): ${message}`);
}

/** Compile workflow cells and expressions into artifacts. Does not execute user code. */
export async function buildWorkflow(
  workflow: Workflow,
  environment: PreparedEnvironment,
  artifacts: ArtifactBuilder,
  cacheRoot = workflowDir(),
): Promise<BuildResult> {
  const collected = collectBuildUnits(workflow);
  const built = new Map<string, Artifact>();
  const code: CodeArtifactBinding[] = [];
  const expressions: ExpressionArtifactBinding[] = [];

  for (const cell of collected.code) {
    try {
      const artifact = await loadOrBuildArtifact(environment, artifacts, "code", cell.source, cell.name, cacheRoot);
      built.set(artifact.id, artifact);
      code.push({ key: nodeKey(cell.identity), identity: cell.identity, artifactId: artifact.id });
    } catch (error) {
      throw buildError(`Cell '${cell.name}'`, cell.identity, error);
    }
  }

  for (const item of collected.expressions) {
    const label = item.identity.name ?? item.role;
    try {
      const artifact = await loadOrBuildArtifact(
        environment,
        artifacts,
        "expression",
        item.expression,
        label,
        cacheRoot,
      );
      built.set(artifact.id, artifact);
      expressions.push({
        key: item.role === "prompt" ? `${nodeKey(item.identity)}:prompt:${item.index}` : nodeKey(item.identity),
        identity: item.identity,
        role: item.role,
        expression: item.expression,
        index: item.index,
        artifactId: artifact.id,
      });
    } catch (error) {
      throw buildError(`${item.role} '${label}'`, item.identity, error);
    }
  }

  return {
    environmentIdentity: environment.resolvedIdentity,
    artifacts: [...built.values()],
    code,
    expressions,
  };
}
