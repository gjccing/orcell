import { diagnose } from "../lib/workflow-diagnostics.mjs";
import { getSignal } from "orcell/runtime";
import { initializeWorkflow } from "../lib/workflow-run.mjs";

export default async function workflowInitialize(input) {
  return diagnose("initialize", input, () => initializeWorkflow(input, getSignal()));
}
