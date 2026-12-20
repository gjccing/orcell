import { resolve } from "node:path";
import { WorkflowContext } from "./context.js";
import { RunLogger } from "./logger.js";
import { EnvironmentLoader, environmentDefinition } from "../loaders/environment.js";
import { loadWorkflow } from "../xml/workflow.js";
import { runCodeCell } from "../runners/code.js";
import { evaluateExpressionLine } from "../runners/expression.js";
import { runLlmCell } from "../runners/llm.js";
import { cellReturnPath, resolveReturnPath } from "./path.js";
import type { ExitNode, GotoNode, InputNode, Step, Workflow, WorkflowNode } from "./types.js";

/** Temporary orchestrator entry. The hierarchical model stays the source of truth. */
interface ScheduledNode {
  node: Step | InputNode | GotoNode | ExitNode;
  scopes: readonly string[];
}

function schedule(nodes: readonly WorkflowNode[], scopes: readonly string[]): ScheduledNode[] {
  const inputs: ScheduledNode[] = [];
  const rest: ScheduledNode[] = [];
  for (const node of nodes) {
    if (node.type === "description") continue;
    if (node.type === "input") {
      inputs.push({ node, scopes });
      continue;
    }
    if (node.type === "scope") {
      rest.push(...schedule(node.nodes, [...scopes, node.name]));
      continue;
    }
    rest.push({ node, scopes });
  }
  return [...inputs, ...rest];
}

function returnName(step: Step, scopes: readonly string[]): string {
  return cellReturnPath(scopes, step.name);
}

/** `/` at the workflow, `/outer/inner` inside nested scopes. */
function loggedScope(scopes: readonly string[]): string {
  return scopes.length ? `/${scopes.join("/")}` : "/";
}

/** One step. `cell-end` records the elapsed milliseconds, including when the step fails. */
async function runStep(
  logger: RunLogger,
  details: Record<string, unknown>,
  body: () => Promise<void>,
): Promise<void> {
  const started = Date.now();
  await logger.write("cell-start", details);
  try {
    await body();
  } finally {
    await logger.write("cell-end", { ...details, duration: Date.now() - started });
  }
}

function insideScope(scopes: readonly string[], boundary: readonly string[]): boolean {
  if (boundary.length === 0) return true;
  return scopes.length >= boundary.length && boundary.every((name, index) => scopes[index] === name);
}

/** First step after `boundary`, or the end of the workflow when the boundary is `wf`. */
function indexAfterScope(scheduleList: readonly ScheduledNode[], from: number, boundary: readonly string[]): number {
  for (let index = from + 1; index < scheduleList.length; index += 1) {
    if (!insideScope(scheduleList[index].scopes, boundary)) return index;
  }
  return scheduleList.length;
}

function scheduledWorkflow(workflow: Workflow): ScheduledNode[] {
  return schedule(workflow.nodes, []);
}

export async function runWorkflow(path: string, commandArgs: readonly string[] = []): Promise<unknown> {
  const workflowPath = resolve(path);
  const workflow = await loadWorkflow(workflowPath);
  const steps = scheduledWorkflow(workflow);
  const definition = environmentDefinition(workflow.lang, workflow.version, workflow.dependencies);
  const wf = new WorkflowContext(commandArgs);
  const loader = new EnvironmentLoader();
  const logger = new RunLogger();
  let result: unknown;
  try {
    const environment = await loader.prepareDefinition(definition);
    await logger.write("run-start", {
      workflow: workflowPath,
      cells: steps.length,
      environment: {
        lang: environment.definition.lang,
        version: environment.definition.version,
        runtime: environment.definition.runtime,
        hash: environment.hash,
      },
    });
    const targets = new Map<string, number>();
    steps.forEach((entry, index) => {
      if (entry.node.type === "step") targets.set(cellReturnPath(entry.scopes, entry.node.name), index);
    });
    for (let index = 0; index < steps.length;) {
      const { node, scopes } = steps[index];
      let next = index + 1;
      if (node.type === "exit") {
        const scope = loggedScope(scopes);
        const boundary = node.stop === "all" ? [] : scopes;
        await runStep(logger, { kind: "exit", scope, stop: node.stop }, async () => {
          const value = await evaluateExpressionLine(node.condition, wf, environment, scopes);
          if (value === undefined) throw new Error(`Exit condition returned undefined: ${node.condition}`);
          const leave = Boolean(value);
          await logger.write("exit", { scope, stop: node.stop, leave, value });
          if (leave) next = indexAfterScope(steps, index, boundary);
        });
        index = next;
        continue;
      }
      if (node.type === "goto") {
        const scope = loggedScope(scopes);
        await runStep(logger, { kind: "goto", scope, target: node.target }, async () => {
          const value = await evaluateExpressionLine(node.condition, wf, environment, scopes);
          if (value === undefined) throw new Error(`Goto condition returned undefined: ${node.condition}`);
          const jump = Boolean(value);
          await logger.write("goto", { scope, target: node.target, jump, value });
          if (!jump) return;
          const target = targets.get(resolveReturnPath(node.target, scopes));
          if (target === undefined) throw new Error(`Goto target '${node.target}' was not found`);
          next = target;
        });
        index = next;
        continue;
      }
      if (node.type === "input") {
        const scope = loggedScope(scopes);
        await runStep(logger, { kind: "input", scope, name: node.name }, async () => {
          const value = await evaluateExpressionLine(node.expression, wf, environment, scopes);
          wf.recordInput(node.name, value);
          await logger.write("input", { scope, name: node.name, value });
        });
        index = next;
        continue;
      }
      const scope = loggedScope(scopes);
      await runStep(logger, { cell: node.name, kind: node.executor, scope }, async () => {
        result = node.executor === "code"
          ? await runCodeCell(node, wf, environment, logger)
          : await runLlmCell(node, wf, logger, environment);
        wf.recordReturn(returnName(node, scopes), result);
        if (node.executor === "llm") await logger.write("return", { cell: node.name, scope, value: result });
      });
      index = next;
    }
    await logger.write("run-end", { result });
    return result;
  } catch (error) {
    await logger.write("run-error", { message: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    await logger.flush();
  }
}
