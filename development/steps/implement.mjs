import { getSignal } from "orcell/runtime";
import { runImplement } from "../lib/phase-ops.mjs";

export default async function implementPhase(input) {
  return runImplement(input.request ?? input, getSignal());
}
