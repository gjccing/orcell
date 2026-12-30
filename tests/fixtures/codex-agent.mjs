#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  writeJsonlText("{not-json");
} else if (mode === "quota") {
  writeEvent({
    type: "turn.failed",
    error: { code: "usage_limit_exceeded", reset_at: "2026-12-29T00:00:00Z" },
  });
  process.exit(1);
} else if (mode === "quota-short") {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({
    type: "turn.failed",
    error: {
      code: "usage_limit_exceeded",
      reset_at: process.env.ORCELL_CODEX_FIXTURE_RETRY_AT ?? "2026-12-29T00:00:30Z",
    },
  });
  process.exit(1);
} else if (mode === "quota-long") {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({
    type: "turn.failed",
    error: {
      code: "usage_limit_exceeded",
      reset_at: process.env.ORCELL_CODEX_FIXTURE_RETRY_AT ?? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    },
  });
  process.exit(1);
} else if (mode === "quota-unknown") {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({
    type: "turn.failed",
    error: { code: "usage_limit_exceeded" },
  });
  process.exit(1);
} else if (mode === "quota-message") {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "error",
    message: "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:25 PM.",
  });
  writeEvent({
    type: "turn.failed",
    error: {
      message: "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:25 PM.",
    },
  });
  process.exit(1);
} else if (mode === "provider-message") {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({
    type: "turn.failed",
    error: { message: "model overloaded, retry later" },
  });
  process.exit(1);
} else if (mode === "session-then-fail") {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  process.stdout.write("{not-json\n");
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
} else if (mode === "planner-quota-then-ready") {
  const launches = readLaunchCount(fixtureDirectory);
  if (launches <= 1) {
    writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
    writeEvent({
      type: "turn.failed",
      error: {
        code: "usage_limit_exceeded",
        reset_at: process.env.ORCELL_CODEX_FIXTURE_RETRY_AT ?? "2026-12-29T00:00:30Z",
      },
    });
    process.exit(1);
  } else {
    writeJsonl(successPlanner(stdin));
  }
} else if (mode === "planner-two-decisions") {
  const launches = readLaunchCount(fixtureDirectory);
  if (launches <= 1) {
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
  } else if (launches === 2) {
    writeJsonl({
      role: "planner",
      phase: readField(stdin, "Phase"),
      status: "decision_request",
      prompt: null,
      decision: {
        question: "Should the retry stay on the same session?",
        options: ["same-session", "fresh-session"],
        recommendation: "same-session",
        evidence: "The first decision is already recorded.",
        independentWork: "No extra files were changed.",
      },
    });
  } else {
    writeJsonl(successPlanner(stdin));
  }
} else if (mode === "planner-decision-then-ready") {
  const launches = readLaunchCount(fixtureDirectory);
  if (launches <= 1) {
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
    writeJsonl(successPlanner(stdin));
  }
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
} else if (mode === "missing-field") {
  const output = successReview(stdin, "PASS");
  delete output.findings;
  writeJsonl(output);
} else if (mode === "extra-field") {
  writeJsonl({
    ...successReview(stdin, "PASS"),
    extra: true,
  });
} else if (mode === "wrong-type") {
  writeJsonl({
    ...successReview(stdin, "PASS"),
    findings: "none",
  });
} else if (mode === "sha-number") {
  writeJsonl({
    ...successReview(stdin, "PASS"),
    baseSha: 1,
  });
} else if (mode === "pass-with-findings") {
  writeJsonl({
    ...successReview(stdin, "PASS"),
    findings: [
      {
        location: "development/steps/codex.mjs:1",
        evidence: "PASS must not carry findings",
        impact: "Contradictory verdict",
        regressionTest: "tests/codex-adapter.test.mjs",
      },
    ],
  });
} else if (mode === "pass-with-fix-prompt") {
  writeJsonl({
    ...successReview(stdin, "PASS"),
    fixPrompt: "This must not be present on PASS.",
  });
} else if (mode === "pass-with-reason") {
  writeJsonl({
    ...successReview(stdin, "PASS"),
    reason: "This must not be present on PASS.",
  });
} else if (mode === "changes-without-findings") {
  writeJsonl({
    ...successReview(stdin, "CHANGES_REQUESTED"),
    findings: [],
    fixPrompt: "Repair the candidate.",
  });
} else if (mode === "planner-ready-with-decision") {
  writeJsonl({
    ...successPlanner(stdin),
    decision: {
      question: "Which sandbox should the adapter use?",
      options: ["read-only", "workspace-write"],
      recommendation: "read-only",
      evidence: "Planner and reviewer must not edit the tree.",
      independentWork: "CLI verification is complete.",
    },
  });
} else if (mode === "planner-decision-with-prompt") {
  writeJsonl({
    role: "planner",
    phase: readField(stdin, "Phase"),
    status: "decision_request",
    prompt: "Implement the assigned phase.",
    decision: {
      question: "Which sandbox should the adapter use?",
      options: ["read-only", "workspace-write"],
      recommendation: "read-only",
      evidence: "Planner and reviewer must not edit the tree.",
      independentWork: "CLI verification is complete.",
    },
  });
} else if (mode === "no-turn-completed") {
  writeEvent({ type: "thread.started", thread_id: "fixture" });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "item.completed",
    item: {
      id: "item_1",
      type: "agent_message",
      text: JSON.stringify(successReview(stdin, "PASS")),
    },
  });
} else if (mode === "partial-jsonl") {
  process.stdout.write('{"type":"thread.started"}\n{"type":"item.completed"');
} else if (mode === "message-after-failure") {
  writeEvent({ type: "thread.started", thread_id: "fixture" });
  writeEvent({ type: "turn.started" });
  writeEvent({ type: "turn.failed", error: { message: "fixture turn failed" } });
  writeEvent({
    type: "item.completed",
    item: {
      id: "item_1",
      type: "agent_message",
      text: JSON.stringify(successReview(stdin, "PASS")),
    },
  });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
} else if (mode === "generic-then-quota") {
  writeEvent({ type: "error", message: "temporary fixture error" });
  writeEvent({
    type: "turn.failed",
    error: { code: "usage_limit_exceeded", reset_at: "2026-12-29T00:00:00Z" },
  });
  process.exit(1);
} else if (mode === "retry-seconds") {
  writeEvent({
    type: "error",
    code: "rate_limit_exceeded",
    retry_after_seconds: 30,
  });
  process.exit(1);
} else if (mode === "illegal-retry") {
  writeEvent({
    type: "turn.failed",
    error: {
      code: "usage_limit_exceeded",
      reset_at: "2026-12-29T00:00:00+00:00",
      retry_after: "30",
    },
  });
  process.exit(1);
} else if (mode === "previous-turn-complete") {
  writeEvent({ type: "thread.started", thread_id: "fixture-session" });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "item.completed",
    item: {
      id: "item_1",
      type: "agent_message",
      text: JSON.stringify({ answer: "previous" }),
    },
  });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  writeEvent({ type: "turn.started" });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
} else if (mode === "retry-seconds-overflow") {
  writeEvent({
    type: "error",
    code: "rate_limit_exceeded",
    retry_after_seconds: 1e20,
  });
  process.exit(1);
} else if (mode === "illegal-utc-date") {
  writeEvent({
    type: "turn.failed",
    error: {
      code: "usage_limit_exceeded",
      reset_at: "2026-02-31T00:00:00Z",
    },
  });
  process.exit(1);
} else if (mode === "text-success") {
  writeJsonlText(process.env.ORCELL_CODEX_FIXTURE_OUTPUT ?? "plain agent text");
} else if (mode === "schema-success") {
  writeJsonlText(process.env.ORCELL_CODEX_FIXTURE_OUTPUT ?? '{"answer":"ok"}');
} else if (mode === "schema-mismatch") {
  writeJsonl({ extra: true });
} else if (mode === "session-mismatch") {
  writeEvent({ type: "thread.started", thread_id: "other-codex-session" });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text: "plain agent text" },
  });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
} else if (mode === "message-outside-turn") {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({
    type: "item.completed",
    item: { id: "item_0", type: "agent_message", text: "outside turn" },
  });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text: "plain agent text" },
  });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
} else if (mode === "duplicate-turn-completed") {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text: "plain agent text" },
  });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
} else if (mode === "unfinished-then-next-turn") {
  writeEvent({ type: "thread.started", thread_id: "codex-fixture-session" });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text: "first turn" },
  });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "item.completed",
    item: { id: "item_2", type: "agent_message", text: "plain agent text" },
  });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
} else if (mode === "implement-success") {
  const failing = stdin.includes("VERIFICATION FAILURE") || stdin.includes("REVIEW FINDINGS");
  writeImplementerWork(stdin, failing ? "pass" : "implemented");
  writeJsonl(successImplementer(stdin));
} else if (mode === "implement-fail-tests") {
  writeImplementerWork(stdin, "fail");
  writeJsonl(successImplementer(stdin));
} else if (mode === "implement-pass-tests") {
  writeImplementerWork(stdin, "pass");
  writeJsonl(successImplementer(stdin));
} else if (mode === "implement-illegal") {
  writeJsonl({
    ...successImplementer(stdin),
    extra: true,
  });
} else if (mode === "implement-commit") {
  writeImplementerWork(stdin, "committed");
  writeJsonl(successImplementer(stdin));
} else if (stdin.includes("Role: implementer")) {
  const failing = stdin.includes("VERIFICATION FAILURE") || stdin.includes("REVIEW FINDINGS");
  writeImplementerWork(stdin, failing ? "pass" : "implemented");
  writeJsonl(successImplementer(stdin));
} else if (stdin.includes("Role: reviewer")) {
  writeJsonl(successReview(stdin, "PASS"));
} else if (stdin.includes("Role: planner")) {
  writeJsonl(successPlanner(stdin));
} else {
  writeJsonlText(process.env.ORCELL_CODEX_FIXTURE_OUTPUT ?? "plain agent text");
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

function successImplementer(stdinText) {
  return {
    role: "implementer",
    phase: readField(stdinText, "Phase"),
    status: "completed",
    summary: "Implemented the assigned change.",
    reason: null,
  };
}

function writeImplementerWork(stdinText, contents) {
  writeFileSync(join(process.cwd(), "work.txt"), `${contents}\n`);
  if (stdinText.includes("REVIEW FINDINGS")) {
    writeFileSync(join(process.cwd(), "review-fix.txt"), "fixed\n");
  }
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

function readLaunchCount(directory) {
  try {
    const text = readFileSync(join(directory, "launches.log"), "utf8");
    return text.trim() === "" ? 0 : text.trim().split("\n").length;
  } catch {
    return 0;
  }
}

function writeJsonl(output) {
  writeJsonlText(JSON.stringify(output));
}

function sessionForRole() {
  if (stdin.includes("Role: implementer")) {
    return "codex-implementer-session";
  }
  if (stdin.includes("Role: reviewer")) {
    return "codex-reviewer-session";
  }
  return "codex-fixture-session";
}

function writeJsonlText(text) {
  writeEvent({ type: "thread.started", thread_id: sessionForRole() });
  writeEvent({ type: "turn.started" });
  writeEvent({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text },
  });
  writeEvent({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
}

function writeEvent(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}
