import { assessmentSchema, planningSchema, validChecklist, qualityScore, rubric } from "./phase-quality.mjs";
import { unknownFailure } from "./process.mjs";
import { isPlainObject } from "./request.mjs";
import { normalizeSha, readReviewDiff } from "./git-review.mjs";

const SHA_PATTERN = /^[0-9a-f]{40}$/i;

export const plannerSchema = {
  type: "object",
  additionalProperties: false,
  required: ["role", "phase", "status", "prompt", "decision"],
  properties: {
    role: { type: "string", enum: ["planner"] },
    phase: { type: "string" },
    status: { type: "string", enum: ["ready", "decision_request"] },
    prompt: { type: ["string", "null"] },
    decision: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: [
            "question",
            "options",
            "recommendation",
            "evidence",
            "independentWork",
          ],
          properties: {
            question: { type: "string" },
            options: {
              type: "array",
              items: { type: "string" },
            },
            recommendation: { type: "string" },
            evidence: { type: "string" },
            independentWork: { type: "string" },
          },
        },
      ],
    },
  },
};

export const reviewerSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "role",
    "phase",
    "baseSha",
    "candidateSha",
    "verdict",
    "findings",
    "fixPrompt",
    "reason",
  ],
  properties: {
    role: { type: "string", enum: ["reviewer"] },
    phase: { type: "string" },
    baseSha: { type: "string" },
    candidateSha: { type: "string" },
    verdict: {
      type: "string",
      enum: ["PASS", "CHANGES_REQUESTED", "BLOCKED"],
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["location", "evidence", "impact", "regressionTest"],
        properties: {
          location: { type: "string" },
          evidence: { type: "string" },
          impact: { type: "string" },
          regressionTest: { type: "string" },
        },
      },
    },
    // Reserved for compatibility with persisted reviewer audits; the controller builds repairs.
    fixPrompt: { type: "null" },
    reason: { type: ["string", "null"] },
  },
};

export const implementerSchema = {
  type: "object",
  additionalProperties: false,
  required: ["role", "phase", "status", "summary", "reason"],
  properties: {
    role: { type: "string", enum: ["implementer"] },
    phase: { type: "string" },
    status: { type: "string", enum: ["completed", "blocked"] },
    summary: { type: ["string", "null"] },
    reason: { type: ["string", "null"] },
  },
};

export function preparePlanner(input) {
  const request = readRoleRequest(input, "planner");
  return {
    ...request,
    acceptance: input.acceptance,
    schema: input.acceptance ? planningSchema(plannerSchema, input.acceptance) : plannerSchema,
    prompt: [
      `Role: planner`,
      `Phase: ${request.phase}`,
      "Return only JSON that matches the supplied output schema.",
      "Read-only planning: no edits, Git operations, test execution, builds, installs, or external agents.",
      "Inspect only source, tests and decisions relevant to the active phase; the controller confirms Git identity and executes the workflow.",
      ...(input.acceptance ? ["For ready, fill checklist A1 onward in manifest order with one observable evidence target per criterion. For a decision request use null."] : []),
      "If a decision is still open, return status decision_request.",
      "Otherwise return status ready and concise phase-specific implementation notes in prompt. Do not repeat the supplied contract or orchestration instructions.",
      "----- BEGIN CALLER PROMPT -----",
      request.prompt,
      "----- END CALLER PROMPT -----",
    ].join("\n"),
  };
}

export function prepareImplementer(input) {
  const request = readRoleRequest(input, "implementer");
  return {
    ...request,
    schema: implementerSchema,
    prompt: [
      "Role: implementer",
      `Phase: ${request.phase}`,
      "Return only JSON that matches the supplied output schema.",
      "Read development/roles/implementer.md and follow that implementer role.",
      "Implement only the controller-supplied active phase contract and compatible planner notes.",
      "Write implementation and regression tests; the controller runs the mandatory verification. Do not repeat full-suite checks.",
      "Do not commit, push, create a branch, or open a pull request.",
      "Do not invoke other agents or switch providers/models.",
      "----- BEGIN CALLER PROMPT -----",
      request.prompt,
      "----- END CALLER PROMPT -----",
    ].join("\n"),
  };
}

export function prepareCloudImplementer(input) {
  const request = readRoleRequest(input, "implementer");
  return {
    ...request,
    schema: {
      ...implementerSchema,
      properties: {
        ...implementerSchema.properties,
        candidateBranch: { type: ["string", "null"] },
        candidateSha: { type: ["string", "null"] },
      },
    },
    prompt: [
      "Role: implementer",
      `Phase: ${request.phase}`,
      "Return only JSON that matches the supplied output schema.",
      "Implement only the controller-supplied active phase contract and compatible planner notes.",
      "Work in the assigned cloud development environment.",
      "Write regression tests for success, failure and relevant boundaries. Do not claim test results or review your own work.",
      "Do not create a pull request.",
      "Do not push main or the formal target branch, change the controller, alter the plan, or modify unrelated branches.",
      `Formal target branch: ${input.branch ?? "unknown"}. Confirmed base: ${input.baseSha ?? "unknown"}.`,
      "Do not run any local or cloud tests, install, build, or typecheck. The controller verifies locally.",
      "Fetch the formal target ref and verify the confirmed base SHA before editing. If it is not available or the repository is incorrect, return blocked; never use main as a fallback.",
      "For every successful implementation or repair, create a new commit and push it. Keep the same candidate branch within a phase and extend its previous tip.",
      "Push only a candidate branch based on the confirmed base. Never force-push or overwrite other work. Return its exact name as candidateBranch and the pushed commit as candidateSha.",
      "Do not invoke other agents or switch providers/models.",
      "----- BEGIN CALLER PROMPT -----",
      request.prompt,
      "----- END CALLER PROMPT -----",
    ].join("\n"),
  };
}

export async function prepareReviewer(input, signal) {
  const request = readRoleRequest(input, "reviewer");
  request.baseSha = normalizeSha(input.baseSha, "baseSha");
  request.candidateSha = normalizeSha(input.candidateSha, "candidateSha");

  const diff = await readReviewDiff(request, signal);
  if (!diff.ok) {
    return diff;
  }

  const repair = [];
  if (input.previousCandidateSha !== undefined) {
    const previous = normalizeSha(input.previousCandidateSha, "previousCandidateSha");
    const delta = await readReviewDiff({ ...request, baseSha: previous }, signal);
    if (!delta.ok) return delta;
    repair.push(
      `Previous reviewed candidate: ${previous}. Recheck earlier findings and the complete phase diff.`,
      "----- BEGIN REPAIR DIFF -----", delta.stdout, "----- END REPAIR DIFF -----",
    );
  }
  return {
    ok: true,
    ...request,
    acceptance: input.acceptance,
    schema: input.acceptance ? assessmentSchema(reviewerSchema, input.acceptance) : reviewerSchema,
    prompt: [
      "Role: reviewer",
      `Phase: ${request.phase}`,
      "Return only JSON that matches the supplied output schema.",
      ...(input.acceptance ? [
        "Assess every acceptance item A1 onward in order. Cite concrete file, test or diff evidence. PASS requires every item met. For defects use CHANGES_REQUESTED and actionable findings.",
        "If scope, conflicting requirements or a planning mistake prevents a verdict, use BLOCKED and put the exact question in clarification. Otherwise set clarification to null.",
        "Score each category in whole points up to its maximum. Scores are advisory only. Maxima: " + JSON.stringify(rubric),
      ] : []),
      "Do not modify the working tree.",
      "Read development/roles/reviewer.md and follow that reviewer role.",
      "The controller verified Git identity and supplies the full diff. Do not recompute Git status, diff, or test results.",
      "Perform only a static review of the supplied base..candidate diff; inspect relevant unchanged source/tests only when required for a finding.",
      "Return concrete findings (location, evidence, impact, regressionTest) only; set fixPrompt to null. The controller constructs repairs.",
      "Do not execute project code or tests.",
      "Do not edit files.",
      `Base SHA: ${request.baseSha}`,
      `Candidate SHA: ${request.candidateSha}`,
      "----- BEGIN DIFF -----",
      diff.stdout,
      "----- END DIFF -----",
      ...repair,
      "----- BEGIN CALLER PROMPT -----",
      request.prompt,
      "----- END CALLER PROMPT -----",
    ].join("\n"),
  };
}

export function interpretPlannerResult(result, request) {
  if (!result.ok) {
    return result;
  }
  return validatePlanner(result.output, request, result);
}

export function interpretReviewerResult(result, request) {
  if (!result.ok) {
    return result;
  }
  return validateReviewer(result.output, request, result);
}

export function interpretImplementerResult(result, request) {
  if (!result.ok) {
    return result;
  }
  return validateImplementer(result.output, request, result);
}

function readRoleRequest(input, role) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${role} helper input must be an object`);
  }
  if (typeof input.phase !== "string" || input.phase.trim() === "") {
    throw new Error(`${role} helper phase must be a nonblank string`);
  }
  if (typeof input.prompt !== "string" || input.prompt.trim() === "") {
    throw new Error(`${role} helper prompt must be a nonblank string`);
  }
  if (typeof input.cwd !== "string" || input.cwd.trim() === "") {
    throw new Error(`${role} helper cwd must be an absolute project directory`);
  }
  return {
    role,
    phase: input.phase,
    prompt: input.prompt,
    cwd: input.cwd,
  };
}

function validatePlanner(output, request, result) {
  if (!isPlainObject(output)) {
    return withSession(unknownFailure("invalid_structured_output"), result);
  }
  if (output.role !== "planner" || output.phase !== request.phase) {
    return withSession(unknownFailure("scope_mismatch"), result);
  }
  if (request.acceptance && !validChecklist(output, request.acceptance)) {
    return withSession(unknownFailure("invalid_checklist"), result);
  }
  if (output.status === "ready") {
    if (!isNonblankString(output.prompt) || output.decision !== null) {
      return withSession(unknownFailure("invalid_structured_output"), result);
    }
    return success(result, output);
  }
  if (output.status === "decision_request") {
    if (output.prompt !== null || !isDecision(output.decision)) {
      return withSession(unknownFailure("invalid_structured_output"), result);
    }
    return success(result, output);
  }
  return withSession(unknownFailure("invalid_structured_output"), result);
}

function validateImplementer(output, request, result) {
  if (!isPlainObject(output)) {
    return withSession(unknownFailure("invalid_structured_output"), result);
  }
  if (output.role !== "implementer" || output.phase !== request.phase) {
    return withSession(unknownFailure("scope_mismatch"), result);
  }
  if (output.status === "completed") {
    if (!isNonblankString(output.summary) || output.reason !== null) {
      return withSession(unknownFailure("invalid_structured_output"), result);
    }
    return success(result, output);
  }
  if (output.status === "blocked") {
    if (output.summary !== null || !isNonblankString(output.reason)) {
      return withSession(unknownFailure("invalid_structured_output"), result);
    }
    return success(result, output);
  }
  return withSession(unknownFailure("invalid_structured_output"), result);
}

function validateReviewer(output, request, result) {
  if (!isPlainObject(output)) {
    return withSession(unknownFailure("invalid_structured_output"), result);
  }
  if (output.role !== "reviewer" || output.phase !== request.phase) {
    return withSession(unknownFailure("scope_mismatch"), result);
  }
  if (
    isSha(output.baseSha) &&
    isSha(output.candidateSha) &&
    (output.baseSha.toLowerCase() !== request.baseSha ||
      output.candidateSha.toLowerCase() !== request.candidateSha)
  ) {
    return withSession(unknownFailure("scope_mismatch"), result);
  }
  if (!isSha(output.baseSha) || !isSha(output.candidateSha)) {
    return withSession(unknownFailure("invalid_structured_output"), result);
  }

  if (request.acceptance && qualityScore(output, request.acceptance) === null) {
    return withSession(unknownFailure("invalid_assessment"), result);
  }
  const findings = output.findings;
  if (!Array.isArray(findings) || !findings.every(isFinding)) {
    return withSession(unknownFailure("invalid_structured_output"), result);
  }

  if (output.verdict === "PASS") {
    if (findings.length !== 0 || output.fixPrompt !== null || output.reason !== null) {
      return withSession(unknownFailure("invalid_structured_output"), result);
    }
    return success(result, output);
  }
  if (output.verdict === "CHANGES_REQUESTED") {
    if (
      findings.length === 0 ||
      // Accept legacy audited results, but new invocations require null via the schema.
      (output.fixPrompt !== null && !isNonblankString(output.fixPrompt)) ||
      output.reason !== null
    ) {
      return withSession(unknownFailure("invalid_structured_output"), result);
    }
    return success(result, output);
  }
  if (output.verdict === "BLOCKED") {
    if (
      !isNonblankString(output.reason) ||
      findings.length !== 0 ||
      output.fixPrompt !== null
    ) {
      return withSession(unknownFailure("invalid_structured_output"), result);
    }
    return success(result, output);
  }
  return withSession(unknownFailure("invalid_structured_output"), result);
}

function isDecision(decision) {
  return (
    isPlainObject(decision) &&
    isNonblankString(decision.question) &&
    Array.isArray(decision.options) &&
    decision.options.length >= 2 &&
    decision.options.every((option) => isNonblankString(option)) &&
    isNonblankString(decision.recommendation) &&
    typeof decision.evidence === "string" &&
    typeof decision.independentWork === "string"
  );
}

function isFinding(finding) {
  return (
    isPlainObject(finding) &&
    isNonblankString(finding.location) &&
    isNonblankString(finding.evidence) &&
    isNonblankString(finding.impact) &&
    isNonblankString(finding.regressionTest)
  );
}

function isSha(value) {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

function isNonblankString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function success(result, output) {
  return {
    ok: true,
    text: result.text,
    output,
    sessionId: result.sessionId,
  };
}

function withSession(failure, result) {
  return {
    ...failure,
    sessionId: result.sessionId ?? null,
  };
}
