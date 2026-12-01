import { resolve } from "node:path";
import { WorkflowContext } from "./context.js";
import { RunLogger } from "./logger.js";
import { EnvironmentLoader, expressionEnvironmentDefinition } from "../loaders/environment.js";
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
  const expressionDefinition = expressionEnvironmentDefinition(workflow.lang, workflow.version);
  const wf = new WorkflowContext(commandArgs);
  const loader = new EnvironmentLoader();
  const logger = new RunLogger();
  let result: unknown;
  try {
    const expressionEnvironment = await loader.prepareDefinition(expressionDefinition);
    await logger.write("run-start", {
      workflow: workflowPath,
      cells: workflow.cells.length,
      expression: {
        lang: expressionEnvironment.definition.lang,
        version: expressionEnvironment.definition.version,
        runtime: expressionEnvironment.definition.runtime,
        hash: expressionEnvironment.hash,
      },
    });
    // TODO: a workflow loop so one LLM cell can judge one item at a time. See README.md.
    const targets = new Map<string, number>();
    workflow.cells.forEach((cell, index) => {
      if (cell.kind === "code" || cell.kind === "llm") targets.set(cellReturnPath(cell.scopes, cell.name), index);
    });
    for (let index = 0; index < workflow.cells.length;) {
      const cell = workflow.cells[index];
      if (cell.kind === "exit") {
        const scope = cell.scopes.length ? `/${cell.scopes.join("/")}` : "/";
        const boundary = cell.stop === "all" ? [] : cell.scopes;
        await logger.write("cell-start", { kind: "exit", scope, stop: cell.stop });
        const value = await evaluateExpressionLine(cell.condition, wf, expressionEnvironment, cell.scopes);
        if (value === undefined) throw new Error(`Exit condition returned undefined: ${cell.condition}`);
        const leave = Boolean(value);
        await logger.write("exit", { scope, stop: cell.stop, leave, value });
        await logger.write("cell-end", { kind: "exit", scope, stop: cell.stop });
        index = leave ? indexAfterScope(workflow.cells, index, boundary) : index + 1;
        continue;
      }
      if (cell.kind === "goto") {
        await logger.write("cell-start", { kind: "goto", target: cell.target });
        const value = await evaluateExpressionLine(cell.condition, wf, expressionEnvironment, cell.scopes);
        if (value === undefined) throw new Error(`Goto condition returned undefined: ${cell.condition}`);
        const jump = Boolean(value);
        await logger.write("goto", { target: cell.target, jump, value });
        await logger.write("cell-end", { kind: "goto", target: cell.target });
        if (jump) {
          const next = targets.get(resolveReturnPath(cell.target, cell.scopes));
          if (next === undefined) throw new Error(`Goto target '${cell.target}' was not found`);
          index = next;
          continue;
        }
        index += 1;
        continue;
      }
      if (cell.kind === "input") {
        await logger.write("cell-start", { kind: "input", name: cell.name });
        const value = await evaluateExpressionLine(cell.expression, wf, expressionEnvironment, cell.scopes);
        wf.recordInput(cell.name, value);
        await logger.write("input", { name: cell.name, value });
        await logger.write("cell-end", { kind: "input", name: cell.name });
        index += 1;
        continue;
      }
      await logger.write("cell-start", { cell: cell.name, kind: cell.kind });
      result = cell.kind === "code"
        ? await runCodeCell(cell, wf, workflowPath, loader, logger)
        : await runLlmCell(cell, wf, logger, expressionEnvironment);
      wf.recordReturn(returnName(cell), result);
      if (cell.kind === "llm") await logger.write("return", { cell: cell.name, value: result });
      await logger.write("cell-end", { cell: cell.name });
      index += 1;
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
