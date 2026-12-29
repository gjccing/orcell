import { getSignal } from "orcell/runtime";
import { runReview } from "../lib/phase-ops.mjs";

export default async function reviewPhase(input) {
  return runReview(input.request ?? input, getSignal());
}
