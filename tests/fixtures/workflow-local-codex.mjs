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
if (mode === "quota-message") {
  const retry = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const hour = retry.getHours() % 12 || 12;
  const clock = `${hour}:${String(retry.getMinutes()).padStart(2, "0")} ${retry.getHours() < 12 ? "AM" : "PM"}`;
  const message = `You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at ${clock}.`;
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({ type: "turn.started" });
  writeEvent({ type: "error", message });
  writeEvent({ type: "turn.failed", error: { message } });
  process.exit(1);
} else if (stdin.includes("Role: planner")) {
  if (mode === "decision" && launches === 1) {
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
  if (mode === "review-fix" && reviews === 1) {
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
      fixPrompt: "Stay on this phase and repair the reported finding.",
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
  const session = stdin.includes("Role: reviewer")
    ? "codex-reviewer-session"
    : "codex-planner-session";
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
