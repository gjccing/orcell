import { getSignal } from "orcell/runtime";
import { initializeWorkflow } from "../lib/workflow-run.mjs";

export default async function workflowInitialize(input) {
  return initializeWorkflow(input, getSignal());
}
