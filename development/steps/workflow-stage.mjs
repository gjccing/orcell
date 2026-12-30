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
  const request = withStepSettings(input);
  return diagnose(stage, request, () => execute({ ...input, request }));
}

// Apply only this invocation's role settings. Sibling steps keep their own handle.
function withStepSettings({ stage, request, provider, model, providerSwitch, fallbackProvider, fallbackModel }) {
  const role = stage === "review" ? "reviewer" : stage;
  if (!["planner", "developer", "reviewer"].includes(role) || provider === undefined) return request;
  const settings = { ...request.handle.settings, [role + "Provider"]: provider, [role + "Model"]: model };
  if (role === "developer") {
    Object.assign(settings, { providerSwitch, fallbackProvider, fallbackModel });
  }
  return { ...request, handle: { ...request.handle, settings } };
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
