#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const fixtureDirectory = process.env.ORCELL_CURSOR_FIXTURE_DIR;
const mode = process.env.ORCELL_CURSOR_FIXTURE_MODE ?? "success";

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

const record = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  pid: process.pid,
  stdin,
};
writeFileSync(join(fixtureDirectory, "last-launch.json"), JSON.stringify(record));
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
} else if (mode === "fail") {
  process.stderr.write("fixture-secret-stderr\n");
  process.stdout.write("should-not-be-success\n");
  process.exit(7);
} else if (mode === "stderr-ok") {
  process.stderr.write("fixture-secret-stderr\n");
  writeResult(callerPrompt(stdin));
} else if (mode === "overflow-stdout") {
  process.stdout.write("x".repeat(1_048_577));
} else if (mode === "overflow-stderr") {
  process.stderr.write("e".repeat(1_048_577));
  writeResult(callerPrompt(stdin));
} else if (mode === "crash") {
  process.kill(process.pid, "SIGKILL");
} else if (mode === "invalid-json") {
  process.stdout.write("{not-json\n");
} else if (mode === "schema-mismatch") {
  writeResult(JSON.stringify({ extra: true }));
} else if (mode === "schema-success") {
  writeResult(process.env.ORCELL_CURSOR_FIXTURE_OUTPUT ?? '{"answer":"ok"}');
} else if (mode === "session-mismatch") {
  writeResult(callerPrompt(stdin), "22222222-2222-4222-8222-222222222222");
} else if (mode === "invalid-session-id") {
  writeResult(callerPrompt(stdin), "not-a-uuid");
} else if (mode === "usage") {
  writeResult(callerPrompt(stdin), "11111111-1111-4111-8111-111111111111", {
    input_tokens: 11,
    output_tokens: 7,
    total_tokens: 18,
  });
} else if (mode === "planner-success") {
  writeResult(JSON.stringify({
    role: "planner",
    phase: readField(stdin, "Phase"),
    status: "ready",
    prompt: "Implement the assigned phase.",
    decision: null,
  }));
} else if (mode === "implement-success" || stdin.includes("Role: implementer")) {
  const failing = stdin.includes("VERIFICATION FAILURE") || stdin.includes("REVIEW FINDINGS");
  writeFileSync(join(process.cwd(), "work.txt"), `${failing || mode === "implement-pass-tests" ? "pass" : mode === "implement-fail-tests" ? "fail" : "implemented"}\n`);
  if (stdin.includes("REVIEW FINDINGS")) {
    writeFileSync(join(process.cwd(), "review-fix.txt"), "fixed\n");
  }
  writeResult(JSON.stringify({
    role: "implementer",
    phase: readField(stdin, "Phase"),
    status: "completed",
    summary: "Implemented the assigned change.",
    reason: null,
  }), sessionForCursor(stdin));
} else if (mode === "implement-illegal") {
  writeResult(JSON.stringify({
    role: "implementer",
    phase: readField(stdin, "Phase"),
    status: "completed",
    summary: "Implemented the assigned change.",
    reason: null,
    extra: true,
  }), sessionForCursor(stdin));
} else if (mode === "quota-text") {
  process.stderr.write("quota exceeded please retry\n");
  process.exit(1);
} else if (mode === "descendant") {
  const { spawn } = await import("node:child_process");
  spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
    {
      detached: false,
      stdio: "ignore",
    },
  );
  writeResult(callerPrompt(stdin));
} else {
  writeResult(callerPrompt(stdin));
}

function callerPrompt(stdinText) {
  const marker = "\nReturn only JSON that matches this JSON Schema.\n";
  const index = stdinText.indexOf(marker);
  return index === -1 ? stdinText : stdinText.slice(0, index);
}

function readField(text, label) {
  const match = text.match(new RegExp(`^${label}: (.+)$`, "m"));
  return match?.[1] ?? "";
}

function sessionForCursor(stdinText) {
  const resumeIndex = process.argv.indexOf("--resume");
  if (resumeIndex !== -1 && process.argv[resumeIndex + 1]) {
    return process.argv[resumeIndex + 1];
  }
  if (stdinText.includes("Role: implementer")) {
    return "33333333-3333-4333-8333-333333333333";
  }
  if (stdinText.includes("Role: reviewer")) {
    return "44444444-4444-4444-8444-444444444444";
  }
  return "11111111-1111-4111-8111-111111111111";
}

function writeResult(
  result,
  sessionId = "11111111-1111-4111-8111-111111111111",
  usage = undefined,
) {
  const payload = {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    result,
    session_id: sessionId,
    request_id: "cursor-fixture-request",
  };
  if (usage !== undefined) {
    payload.usage = usage;
  }
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}
