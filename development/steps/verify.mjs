import { getSignal } from "orcell/runtime";
import { runVerify } from "../lib/phase-ops.mjs";

export default async function verifyPhase(input) {
  return runVerify(input.request ?? input, getSignal());
}
