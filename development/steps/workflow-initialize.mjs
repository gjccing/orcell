import { diagnose } from "../lib/workflow-diagnostics.mjs";
import { getSignal } from "orcell/runtime";
import { attachHostRunLog, detachDevelopmentRunLog } from "../lib/run-log.mjs";
import { initializeWorkflow } from "../lib/workflow-run.mjs";

export default async function workflowInitialize(input) {
  attachHostRunLog(input?.cwd ?? process.cwd());
  let initialized;
  try {
    initialized = await diagnose("initialize", input, () => initializeWorkflow(input, getSignal()));
    return initialized;
  } finally {
    if (initialized?.ok !== true || initialized.completed === true) detachDevelopmentRunLog();
  }
}
