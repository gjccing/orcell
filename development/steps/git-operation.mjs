import { getSignal } from "orcell/runtime";
import { runGitOperation } from "../lib/phase-ops.mjs";

export default async function gitOperation(input) {
  return runGitOperation(input.request ?? input, getSignal());
}
