import { getSignal } from "orcell/runtime";
import { runFix } from "../lib/phase-ops.mjs";

export default async function fixPhase(input) {
  return runFix(input.request ?? input, getSignal());
}
