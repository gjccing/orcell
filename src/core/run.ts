import { resolve } from "node:path";
import { WorkflowContext } from "./context.js";
import { RunLogger } from "./logger.js";
import { EnvironmentLoader, expressionEnvironmentDefinition } from "../loaders/environment.js";
import { loadWorkflow } from "../xml/workflow.js";
import { runCodeCell } from "../runners/code.js";
import { evaluateExpressionLine } from "../runners/expression.js";
import { runLlmCell } from "../runners/llm.js";

export async function runWorkflow(path: string): Promise<unknown> {
  const workflowPath = resolve(path);
  const workflow = await loadWorkflow(workflowPath);
  const expressionDefinition = expressionEnvironmentDefinition(workflow.lang, workflow.version);
  const wf = new WorkflowContext();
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
      if (cell.kind !== "goto") targets.set(cell.name, index);
    });
    for (let index = 0; index < workflow.cells.length;) {
      const cell = workflow.cells[index];
      if (cell.kind === "goto") {
        await logger.write("cell-start", { kind: "goto", target: cell.target });
        const value = await evaluateExpressionLine(cell.condition, wf, expressionEnvironment);
        if (value === undefined) throw new Error(`Goto condition returned undefined: ${cell.condition}`);
        const jump = Boolean(value);
        await logger.write("goto", { target: cell.target, jump, value });
        await logger.write("cell-end", { kind: "goto", target: cell.target });
        if (jump) {
          const next = targets.get(cell.target);
          if (next === undefined) throw new Error(`Goto target '${cell.target}' was not found`);
          index = next;
          continue;
        }
        index += 1;
        continue;
      }
      await logger.write("cell-start", { cell: cell.name, kind: cell.kind });
      result = cell.kind === "code"
        ? await runCodeCell(cell, wf, workflowPath, loader, logger)
        : await runLlmCell(cell, wf, logger, expressionEnvironment);
      wf.recordReturn(cell.name, result);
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
