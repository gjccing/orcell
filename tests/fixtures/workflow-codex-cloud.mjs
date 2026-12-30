#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stdout.write("Usage: codex exec --cloud --json --env <ENV_ID> resume <SESSION>\n");
  process.exit(0);
}

const fixtureDirectory = process.env.ORCELL_CODEX_CLOUD_FIXTURE_DIR;
const remote = process.env.ORCELL_WORKFLOW_REMOTE;
const branch = process.env.ORCELL_WORKFLOW_CANDIDATE_BRANCH ?? "cursor/candidate-codex";
const mode = process.env.ORCELL_CODEX_CLOUD_MODE ?? "success";

if (!fixtureDirectory || !remote) {
  process.stderr.write("cloud fixture environment missing\n");
  process.exit(2);
}

mkdirSync(fixtureDirectory, { recursive: true });
const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
}
const stdin = Buffer.concat(chunks).toString("utf8");
appendFileSync(join(fixtureDirectory, "cloud-launches.log"), `${process.pid}\n`);
writeFileSync(
  join(fixtureDirectory, "last-cloud.json"),
  JSON.stringify({ argv: args, stdin }),
);

if (mode === "quota-short" && launchCount(fixtureDirectory) === 1) {
  writeEvent({ type: "thread.started", thread_id: "codex-cloud-session" });
  writeEvent({
    type: "turn.failed",
    error: {
      code: "usage_limit_exceeded",
      reset_at: process.env.ORCELL_CODEX_CLOUD_RETRY_AT,
    },
  });
  process.exit(1);
}

if (mode === "quota-long") {
  writeEvent({ type: "thread.started", thread_id: "codex-cloud-session" });
  writeEvent({
    type: "turn.failed",
    error: {
      code: "usage_limit_exceeded",
      reset_at: process.env.ORCELL_CODEX_CLOUD_RETRY_AT,
    },
  });
  process.exit(1);
}

if (mode === "quota-unknown") {
  writeEvent({ type: "thread.started", thread_id: "codex-cloud-session" });
  writeEvent({
    type: "turn.failed",
    error: { code: "usage_limit_exceeded" },
  });
  process.exit(1);
}

const failing =
  mode === "fail-then-fix" &&
  !stdin.includes("VERIFICATION FAILURE") &&
  !stdin.includes("REVIEW FINDINGS");
publishCandidate(failing ? "fail" : "pass", stdin.includes("REVIEW FINDINGS"));
writeFileSync(join(process.cwd(), ".workflow", "codex-candidate-branch"), `${branch}\n`);

const session = args.includes("resume")
  ? args[args.indexOf("resume") + 1]
  : "codex-cloud-session";
writeEvent({ type: "thread.started", thread_id: session });
writeEvent({ type: "turn.started" });
writeEvent({
  type: "item.completed",
  item: {
    id: "item_1",
    type: "agent_message",
    text: JSON.stringify({
      role: "implementer",
      phase: readField(stdin, "Phase"),
      status: "completed",
      summary: "Implemented the assigned change.",
      reason: null,
      candidateBranch: branch,
      candidateSha: git(join(fixtureDirectory, "cloud-work"), ["rev-parse", "HEAD"]),
    }),
  },
});
writeEvent({ type: "turn.completed", usage: { input_tokens: 2, output_tokens: 2 } });

function publishCandidate(contents, reviewFix) {
  const work = join(fixtureDirectory, "cloud-work");
  mkdirSync(work, { recursive: true });
  git(work, ["init", "-b", "cloud"]);
  git(work, ["config", "user.name", "Cloud"]);
  git(work, ["config", "user.email", "cloud@example.test"]);
  try {
    git(work, ["remote", "add", "origin", remote]);
  } catch {
    // The fixture remote already exists on later launches.
  }
  git(work, ["fetch", "origin"]);
  git(work, ["checkout", "-B", "cloud", "origin/main"]);
  writeFileSync(join(work, "work.txt"), `${contents}\n`);
  writeFileSync(join(work, "phase.txt"), `${readField(stdin, "Phase") || "fixture"}\n`);
  if (reviewFix) {
    writeFileSync(join(work, "review-fix.txt"), "fixed\n");
  }
  git(work, ["add", "--", "work.txt", "phase.txt"]);
  if (reviewFix) {
    git(work, ["add", "--", "review-fix.txt"]);
  }
  git(work, ["commit", "-m", "cloud candidate"]);
  git(work, ["push", "-f", "origin", `HEAD:refs/heads/${branch}`]);
}

function git(cwd, gitArgs) {
  return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...gitArgs], {
    encoding: "utf8",
  }).trim();
}

function readField(text, label) {
  const match = text.match(new RegExp(`^${label}: (.+)$`, "m"));
  return match?.[1] ?? "";
}

function launchCount(directory) {
  try {
    const text = readFileSync(join(directory, "cloud-launches.log"), "utf8");
    return text.trim() === "" ? 0 : text.trim().split("\n").length;
  } catch {
    return 0;
  }
}

function writeEvent(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}
