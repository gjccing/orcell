import { getSignal } from "orcell/runtime";
import { runPlannerFlow } from "../lib/planner-flow.mjs";

export default async function planPhase(input) {
  return runPlannerFlow(input, getSignal());
}
