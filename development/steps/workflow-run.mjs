import { getSignal } from "orcell/runtime";
import { runPhaseLoop } from "../lib/workflow-run.mjs";

export default async function workflowRun(input) {
  if (input.initialized?.ok !== true) {
    return input.initialized ?? { ok: false, reason: "initialize_failed" };
  }
  return runPhaseLoop(input.initialized.context, getSignal());
}
