import { resolve } from "node:path";
import { WorkflowContext } from "./context.js";
import { RunLogger } from "./logger.js";
import { EnvironmentLoader, environmentDefinition } from "../loaders/environment.js";
import { loadWorkflow } from "../xml/workflow.js";
import { runCodeCell } from "../runners/code.js";
import { evaluateExpressionLine } from "../runners/expression.js";
import { runLlmCell } from "../runners/llm.js";
import { cellReturnPath, resolveReturnPath } from "./path.js";
import type { ExecutableCell, WorkflowStep } from "./types.js";

function returnName(cell: ExecutableCell): string {
  return cellReturnPath(cell.scopes, cell.name);
}

function scopePath(step: WorkflowStep): readonly string[] {
  return step.scopes ?? [];
}

/** `/` at the workflow, `/outer/inner` inside nested scopes. */
function loggedScope(scopes: readonly string[] | undefined): string {
  return scopes && scopes.length ? `/${scopes.join("/")}` : "/";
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

function insideScope(step: WorkflowStep, boundary: readonly string[]): boolean {
  if (boundary.length === 0) return true;
  const path = scopePath(step);
  return path.length >= boundary.length && boundary.every((name, index) => path[index] === name);
}

/** First step after `boundary`, or the end of the workflow when the boundary is `wf`. */
function indexAfterScope(cells: readonly WorkflowStep[], from: number, boundary: readonly string[]): number {
  for (let index = from + 1; index < cells.length; index += 1) {
    if (!insideScope(cells[index], boundary)) return index;
  }
  return cells.length;
}

export async function runWorkflow(path: string, commandArgs: readonly string[] = []): Promise<unknown> {
  const workflowPath = resolve(path);
  const workflow = await loadWorkflow(workflowPath);
  const definition = environmentDefinition(workflow.lang, workflow.version, workflow.dependencies);
  const wf = new WorkflowContext(commandArgs);
  const loader = new EnvironmentLoader();
  const logger = new RunLogger();
  let result: unknown;
  try {
    const environment = await loader.prepareDefinition(definition);
    await logger.write("run-start", {
      workflow: workflowPath,
      cells: workflow.cells.length,
      environment: {
        lang: environment.definition.lang,
        version: environment.definition.version,
        runtime: environment.definition.runtime,
        hash: environment.hash,
      },
    });
    const targets = new Map<string, number>();
    workflow.cells.forEach((cell, index) => {
      if (cell.kind === "code" || cell.kind === "llm") targets.set(cellReturnPath(cell.scopes, cell.name), index);
    });
    for (let index = 0; index < workflow.cells.length;) {
      const cell = workflow.cells[index];
      let next = index + 1;
      if (cell.kind === "exit") {
        const scope = loggedScope(cell.scopes);
        const boundary = cell.stop === "all" ? [] : cell.scopes;
        await runStep(logger, { kind: "exit", scope, stop: cell.stop }, async () => {
          const value = await evaluateExpressionLine(cell.condition, wf, environment, cell.scopes);
          if (value === undefined) throw new Error(`Exit condition returned undefined: ${cell.condition}`);
          const leave = Boolean(value);
          await logger.write("exit", { scope, stop: cell.stop, leave, value });
          if (leave) next = indexAfterScope(workflow.cells, index, boundary);
        });
        index = next;
        continue;
      }
      if (cell.kind === "goto") {
        const scope = loggedScope(cell.scopes);
        await runStep(logger, { kind: "goto", scope, target: cell.target }, async () => {
          const value = await evaluateExpressionLine(cell.condition, wf, environment, cell.scopes);
          if (value === undefined) throw new Error(`Goto condition returned undefined: ${cell.condition}`);
          const jump = Boolean(value);
          await logger.write("goto", { scope, target: cell.target, jump, value });
          if (!jump) return;
          const target = targets.get(resolveReturnPath(cell.target, cell.scopes));
          if (target === undefined) throw new Error(`Goto target '${cell.target}' was not found`);
          next = target;
        });
        index = next;
        continue;
      }
      if (cell.kind === "input") {
        const scope = loggedScope(cell.scopes);
        await runStep(logger, { kind: "input", scope, name: cell.name }, async () => {
          const value = await evaluateExpressionLine(cell.expression, wf, environment, cell.scopes);
          wf.recordInput(cell.name, value);
          await logger.write("input", { scope, name: cell.name, value });
        });
        index = next;
        continue;
      }
      const scope = loggedScope(cell.scopes);
      await runStep(logger, { cell: cell.name, kind: cell.kind, scope }, async () => {
        result = cell.kind === "code"
          ? await runCodeCell(cell, wf, environment, logger)
          : await runLlmCell(cell, wf, logger, environment);
        wf.recordReturn(returnName(cell), result);
        if (cell.kind === "llm") await logger.write("return", { cell: cell.name, scope, value: result });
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
