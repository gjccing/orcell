import { diagnose } from "../lib/workflow-diagnostics.mjs";
import { getSignal } from "orcell/runtime";
import {
  acceptanceStage,
  notifyStage,
  reloadWorkflowContext,
  runDeveloperStage,
  runCommitStage,
  runHumanStage,
  runPlannerStage,
  runPublishStage,
  runReviewStage,
  runSyncStage,
  runVerifyStage,
} from "../lib/workflow-run.mjs";

export default async function workflowStage(input) {
  const stage = input.request?.extras?.fix ? "fix" : input.stage;
  return diagnose(stage, input.request, () => execute(input));
}

async function execute(input) {
  const signal = getSignal();
  input = { ...input.request, stage: input.stage };
  const context = await resolveContext(input, signal);
  if (context?.ok === false) {
    return context;
  }
  switch (input.stage) {
    case "planner":
      return runPlannerStage(context, signal);
    case "human":
      return runHumanStage(context, input.planned, signal);
    case "developer":
      return runDeveloperStage(context, input.prompt, input.extras ?? {}, signal);
    case "sync":
      return runSyncStage(context, input.developed, signal);
    case "verify":
      return runVerifyStage(context, signal);
    case "commit":
      return runCommitStage(context, signal);
    case "review":
      return runReviewStage(context, input.candidateSha, signal);
    case "publish":
      return runPublishStage(context, input.candidateSha, signal);
    case "notify":
      return notifyStage(context, input.kind, input.message);
    case "acceptance":
      return acceptanceStage(context, signal);
    default:
      return { ok: false, reason: "unknown_stage" };
  }
}

async function resolveContext(input, signal) {
  if (input.handle) {
    const loaded = await reloadWorkflowContext(input.handle, signal);
    return loaded.ok ? loaded.context : loaded;
  }
  return input.context;
}
