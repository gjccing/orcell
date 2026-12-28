import { getSignal } from "orcell/runtime";
import codexAdapter from "../../development/steps/codex.mjs";
import {
  interpretPlannerResult,
  interpretReviewerResult,
  preparePlanner,
  prepareReviewer,
} from "../../development/lib/roles.mjs";

export default async function roleStep(input) {
  if (input.role === "planner") {
    const prepared = preparePlanner(input);
    const result = await codexAdapter({
      prompt: prepared.prompt,
      cwd: prepared.cwd,
      schema: prepared.schema,
    });
    return interpretPlannerResult(result, prepared);
  }

  if (input.role === "reviewer") {
    const prepared = await prepareReviewer(input, getSignal());
    if (!prepared.ok) {
      return prepared;
    }
    const result = await codexAdapter({
      prompt: prepared.prompt,
      cwd: prepared.cwd,
      schema: prepared.schema,
    });
    return interpretReviewerResult(result, prepared);
  }

  throw new Error("role step requires planner or reviewer");
}
