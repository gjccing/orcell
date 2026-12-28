#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const fixtureDirectory = process.env.ORCELL_CODEX_FIXTURE_DIR;
const mode = process.env.ORCELL_CODEX_FIXTURE_MODE ?? "planner-success";

if (!fixtureDirectory) {
  process.stderr.write("fixture directory missing\n");
  process.exit(2);
}

mkdirSync(fixtureDirectory, { recursive: true });

if (mode === "close-stdin") {
  writeFileSync(join(fixtureDirectory, "pid"), String(process.pid));
  writeFileSync(join(fixtureDirectory, "started"), "1");
  appendFileSync(join(fixtureDirectory, "launches.log"), `${process.pid}\n`);
  writeFileSync(
    join(fixtureDirectory, "last-launch.json"),
    JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      pid: process.pid,
      stdin: "",
    }),
  );
  process.stdin.destroy();
  process.exit(0);
}

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
}
const stdin = Buffer.concat(chunks).toString("utf8");

writeFileSync(
  join(fixtureDirectory, "last-launch.json"),
  JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    pid: process.pid,
    stdin,
  }),
);
appendFileSync(join(fixtureDirectory, "launches.log"), `${process.pid}\n`);
writeFileSync(join(fixtureDirectory, "pid"), String(process.pid));
writeFileSync(join(fixtureDirectory, "started"), "1");

if (mode === "hang") {
  const timer = setInterval(() => {}, 1_000);
  const stop = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} else if (mode === "overflow-stdout") {
  process.stdout.write("x".repeat(1_048_577));
} else if (mode === "overflow-stderr") {
  process.stderr.write("e".repeat(1_048_577));
  writeJsonl(successPlanner(stdin));
} else if (mode === "stream-error") {
  process.stdout.write('{"type":"thread.started"}\n');
  process.stdout.destroy();
} else if (mode === "plain-text") {
  process.stdout.write("PASS\n");
} else if (mode === "empty") {
  process.stdout.write("");
} else if (mode === "invalid-json") {
  writeEvent({ type: "item.completed", item: { type: "agent_message", text: "{not-json" } });
} else if (mode === "quota") {
  writeEvent({
    type: "turn.failed",
    error: { code: "usage_limit_exceeded", reset_at: "2026-12-29T00:00:00Z" },
  });
  process.exit(1);
} else if (mode === "rate-limit") {
  writeEvent({
    type: "error",
    code: "rate_limit_exceeded",
    retry_after: "30",
  });
  process.exit(1);
} else if (mode === "network") {
  writeEvent({
    type: "turn.failed",
    error: { code: "http_connection_failed" },
  });
  process.exit(1);
} else if (mode === "unknown") {
  process.stderr.write("fixture-secret-stderr\n");
  process.stdout.write("should-not-be-success\n");
  process.exit(7);
} else if (mode === "phase-mismatch") {
  writeJsonl({
    ...successPlanner(stdin),
    phase: "other-phase",
  });
} else if (mode === "sha-mismatch") {
  writeJsonl({
    ...successReview(stdin, "PASS"),
    candidateSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  });
} else if (mode === "illegal-verdict") {
  writeJsonl({
    ...successReview(stdin, "PASS"),
    verdict: "APPROVED",
  });
} else if (mode === "planner-decision") {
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
} else if (mode === "review-pass") {
  writeJsonl(successReview(stdin, "PASS"));
} else if (mode === "review-changes") {
  writeJsonl({
    ...successReview(stdin, "CHANGES_REQUESTED"),
    findings: [
      {
        location: "development/steps/codex.mjs:1",
        evidence: "Fixture finding",
        impact: "Review contract is incomplete",
        regressionTest: "tests/codex-adapter.test.mjs",
      },
    ],
    fixPrompt: "Stay on this phase and repair the reported finding.",
  });
} else if (mode === "review-blocked") {
  writeJsonl({
    ...successReview(stdin, "BLOCKED"),
    reason: "The candidate SHA is unavailable.",
  });
} else {
  writeJsonl(successPlanner(stdin));
}

function successPlanner(stdinText) {
  return {
    role: "planner",
    phase: readField(stdinText, "Phase"),
    status: "ready",
    prompt: "Implement the assigned phase.",
    decision: null,
  };
}

function successReview(stdinText, verdict) {
  return {
    role: "reviewer",
    phase: readField(stdinText, "Phase"),
    baseSha: readField(stdinText, "Base SHA"),
    candidateSha: readField(stdinText, "Candidate SHA"),
    verdict,
    findings: [],
    fixPrompt: null,
    reason: null,
  };
}

function readField(text, label) {
  const match = text.match(new RegExp(`^${label}: (.+)$`, "m"));
  return match?.[1] ?? "";
}

function writeJsonl(output) {
  writeEvent({ type: "thread.started", thread_id: "fixture" });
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
