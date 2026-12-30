#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const fixtureDirectory = process.env.ORCELL_CODEX_FIXTURE_DIR;
const mode = process.env.ORCELL_WORKFLOW_LOCAL_MODE ?? "ready";

if (!fixtureDirectory) {
  process.stderr.write("fixture directory missing\n");
  process.exit(2);
}

mkdirSync(fixtureDirectory, { recursive: true });
const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
}
const stdin = Buffer.concat(chunks).toString("utf8");
writeFileSync(
  join(fixtureDirectory, "last-local.json"),
  JSON.stringify({ argv: process.argv.slice(2), stdin }),
);
appendFileSync(join(fixtureDirectory, "local-launches.log"), `${process.pid}\n`);

const modelFlag = process.argv.indexOf("-m");
appendFileSync(join(fixtureDirectory, "local-models.log"),
  (modelFlag === -1 ? "default" : process.argv[modelFlag + 1]) + "\n");
const launches = launchCount(fixtureDirectory);
if (mode === "quota-roles" && [1, 3].includes(launches)) {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({ type: "turn.failed", error: { code: launches === 1 ? "usage_limit_exceeded" : "rate_limit_exceeded",
    reset_at: launches === 1 ? "2026-12-29T04:59:59.999Z" : "2026-12-29T08:00:00.000Z" } });
  process.exit(1);
}
if (mode === "quota-message") {
  const retry = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const hour = retry.getHours() % 12 || 12;
  const clock = `${hour}:${String(retry.getMinutes()).padStart(2, "0")} ${retry.getHours() < 12 ? "AM" : "PM"}`;
  const message = `You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at ${clock}.`;
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({ type: "turn.started" });
  writeEvent({ type: "error", message });
  writeEvent({ type: "turn.failed", error: { message } });
  process.exit(1);
} else if (stdin.includes("Role: planner")) {
  if ((mode === "decision" && launches === 1) || (mode === "consult-owner" && launches === 3)) {
    writeJsonl({
      role: "planner",
      phase: readField(stdin, "Phase"),
      status: "decision_request",
      prompt: null,
      decision: {
        question: "Which sandbox should the adapter use?",
        options: ["read-only", "workspace-write"],
        recommendation: "read-only",
        evidence: "Planner and reviewer must not edit the tree.",
        independentWork: "CLI verification is complete.",
      },
    });
  } else {
    writeJsonl({
      role: "planner",
      phase: readField(stdin, "Phase"),
      status: "ready",
      prompt: process.env.ORCELL_WORKFLOW_LEAK
        ? `Implement the assigned phase. Leaked ${process.env.CURSOR_API_KEY} and ${process.env.DISCORD_BOT_TOKEN}.`
        : "Implement the assigned phase.",
      decision: null,
    });
  }
} else if (stdin.includes("Role: reviewer")) {
  const reviews = reviewCount(fixtureDirectory);
  appendFileSync(join(fixtureDirectory, "review-launches.log"), `${process.pid}\n`);
  if (["clarify", "consult-owner"].includes(mode) && reviews === 1) {
    writeJsonl({
      role: "reviewer", phase: readField(stdin, "Phase"),
      baseSha: readField(stdin, "Base SHA"), candidateSha: readField(stdin, "Candidate SHA"),
      verdict: "BLOCKED", findings: [], fixPrompt: null, reason: "scope unclear",
      clarification: "Does the fixture require a public API change?",
    });
  } else if (mode === "review-fix" && reviews === 1) {
    writeJsonl({
      role: "reviewer",
      phase: readField(stdin, "Phase"),
      baseSha: readField(stdin, "Base SHA"),
      candidateSha: readField(stdin, "Candidate SHA"),
      verdict: "CHANGES_REQUESTED",
      findings: [
        {
          location: "work.txt:1",
          evidence: "Fixture finding",
          impact: "Review contract is incomplete",
          regressionTest: "tests/development-workflow.test.mjs",
        },
      ],
      fixPrompt: null,
      reason: null,
    });
  } else {
    writeJsonl({
      role: "reviewer",
      phase: readField(stdin, "Phase"),
      baseSha: readField(stdin, "Base SHA"),
      candidateSha: readField(stdin, "Candidate SHA"),
      verdict: "PASS",
      findings: [],
      fixPrompt: null,
      reason: null,
    });
  }
} else {
  process.stderr.write("local fixture received an unexpected role\n");
  process.exit(3);
}

function readField(text, label) {
  const match = text.match(new RegExp(`^${label}: (.+)$`, "m"));
  return match?.[1] ?? "";
}

function launchCount(directory) {
  try {
    const text = readFileSync(join(directory, "local-launches.log"), "utf8");
    return text.trim() === "" ? 0 : text.trim().split("\n").length;
  } catch {
    return 0;
  }
}

function reviewCount(directory) {
  try {
    const text = readFileSync(join(directory, "review-launches.log"), "utf8");
    return text.trim() === "" ? 1 : text.trim().split("\n").length + 1;
  } catch {
    return 1;
  }
}

function writeJsonl(output) {
  if (output.role === "planner" && stdin.includes("fill checklist A1")) {
    output.checklist = output.status === "ready" ? { A1: "Check work.txt against fixture tests" } : null;
  }
  if (output.role === "reviewer" && stdin.includes("Assess every acceptance item")) {
    output.assessment = { A1: {
      status: output.verdict === "PASS" ? "met" : output.verdict === "BLOCKED" ? "unclear" : "unmet",
      evidence: "work.txt:1",
    } };
    output.clarification ??= null;
    output.scores = { scope: 35, correctness: 30, tests: 15, architecture: 15, maintainability: 5 };
    if (mode === "clarify") output.scores = { scope: 10, correctness: 10, tests: 5, architecture: 5, maintainability: 2 };
  }
  const resumed = process.argv.includes("resume");
  const session = resumed ? process.argv[process.argv.indexOf("resume") + 1]
    : `codex-${output.role}-${output.phase}`;
  appendFileSync(join(fixtureDirectory, "sessions.jsonl"), JSON.stringify({
    role: output.role, phase: output.phase, session, resumed, stdin,
  }) + "\n");
  writeEvent({ type: "thread.started", thread_id: session });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text: JSON.stringify(output) },
  });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
}

function writeEvent(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}
