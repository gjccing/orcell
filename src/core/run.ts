import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NodeArtifactBuilder } from "../adapters/node/artifacts.js";
import { buildWorkflow } from "../builder/builder.js";
import { loadOrGenerateProgram } from "../generator/cache.js";
import { EnvironmentManager } from "../resources/manager.js";
import { resolveResources } from "../resources/resolver.js";
import { loadWorkflow } from "../xml/workflow.js";

export async function runWorkflow(path: string, commandArgs: readonly string[] = []): Promise<unknown> {
  const workflowPath = resolve(path);
  const workflow = await loadWorkflow(workflowPath);
  const requirements = resolveResources(workflow);
  const environment = await new EnvironmentManager().prepare(requirements);
  const build = await buildWorkflow(workflow, environment, new NodeArtifactBuilder(environment));
  const program = await loadOrGenerateProgram({
    workflow,
    build,
    environment,
    workflowPath,
    version: requirements.version,
  });
  const module = await import(pathToFileURL(program.path).href) as { execute(args?: readonly string[]): Promise<unknown> };
  return module.execute(commandArgs);
}
