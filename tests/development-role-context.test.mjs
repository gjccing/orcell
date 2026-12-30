import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parsePlan, formatPhaseContext, formatDecisionHistory } from "../development/lib/plan.mjs";
import { buildFixPrompt } from "../development/lib/phase-ops.mjs";
import { FAILURE_EXCERPT_BYTES, summarizeVerificationFailure, selectFailureExcerpt } from "../development/lib/verification-failure.mjs";
import { preparePlanner, prepareCloudImplementer, prepareReviewer, interpretReviewerResult } from "../development/lib/roles.mjs";

test("phase context preserves shared notes and hash, without the other manifest phases", () => {
  const phase = (id) => ({ phaseId: id, goal: id + "-goal", scope: id + "-scope", constraints: id + "-constraints", acceptance: [id + "-test"] });
  const plan = parsePlan("# Shared before\r\n\r\n## Manifest\r\n\r\n```json\r\n" +
    JSON.stringify({ planId: "fixture", phases: [phase("one"), phase("two")] }) +
    "\r\n```\r\n\r\nShared after.\r\n");
  assert.equal(plan.ok, true);
  const context = formatPhaseContext(plan, "one");
  for (const term of ["Shared before", "Shared after", "one-goal", "one-scope", "one-constraints", "one-test", plan.hash]) {
    assert.ok(context.includes(term), term);
  }
  assert.doesNotMatch(context, /two-(goal|scope|constraints|test)/);
  assert.throws(() => formatPhaseContext(plan, "missing"), /Unknown active phase/);
  assert.match(formatDecisionHistory({ entries: [{ decisionId: "decision-1", phase: "one", question: "Which?", answer: "A" }] }), /decision-1 \(one\): Which\? => A/);
});

test("verification selects early failure, stack and compiler diagnostics and limits both streams", async t => {
  const dir = await mkdtemp(join(tmpdir(), "orcell-failure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stdoutRef = join(dir, "stdout.log");
  const stderrRef = join(dir, "stderr.log");
  await writeFile(stdoutRef, ["✖ early failure", "AssertionError: expected true", "  at tests/early.test.mjs:9:2",
    ...Array.from({ length: 1000 }, (_, i) => "✔ passed-" + i), "not ok 1001 - late failure", "expected: 5", "actual: 4",
    "ℹ tests 1001", "ℹ pass 999", "ℹ fail 2"].join("\n"));
  await writeFile(stderrRef, ["src/example.ts(1,2): error TS2322: actual error",
    ...Array.from({ length: 100 }, (_, i) => "Error: " + i + "界".repeat(400))].join("\n"));
  const summary = await summarizeVerificationFailure([
    { command: "pnpm run build", status: "passed", exitCode: 0 },
    { command: "pnpm test", status: "failed", exitCode: 1, stdoutRef, stderrRef },
  ]);
  assert.equal(summary.command, "pnpm test");
  assert.equal(summary.exitCode, 1);
  for (const value of ["early failure", "AssertionError", "tests/early.test.mjs:9:2", "late failure", "TS2322"]) {
    assert.ok(summary.excerpt.includes(value), value);
  }
  assert.doesNotMatch(summary.excerpt, /passed-\d+/);
  assert.ok(Buffer.byteLength(summary.excerpt) <= FAILURE_EXCERPT_BYTES);
  assert.equal(summary.stdoutRef, stdoutRef);
  assert.equal(summary.stderrRef, stderrRef);
  assert.match(summary.excerpt, /omitted/);
  assert.match(selectFailureExcerpt("unrecognized diagnostic\n" + "noise\n".repeat(50) + "final line"), /unrecognized diagnostic/);
  assert.match(selectFailureExcerpt("unrecognized diagnostic\n" + "noise\n".repeat(50) + "final line"), /final line/);
});

test("reviewer's observations are rendered by the controller, not a second generated repair prompt", () => {
  const finding = { location: "src/one.js:2", evidence: "missing return", impact: "incorrect result", regressionTest: "checks return" };
  const sha = "a".repeat(40);
  const output = { role: "reviewer", phase: "one", baseSha: sha, candidateSha: sha, verdict: "CHANGES_REQUESTED",
    findings: [finding], fixPrompt: null, reason: null };
  const target = { phase: "one", baseSha: sha, candidateSha: sha };
  assert.equal(interpretReviewerResult({ ok: true, output }, target).ok, true);
  // Existing persisted audits remain readable; their redundant prose is never forwarded.
  assert.equal(interpretReviewerResult({ ok: true, output: { ...output, fixPrompt: "old prompt" } }, target).ok, true);
  const prompt = buildFixPrompt({ phase: "one", branch: "experiment", baseSha: sha, candidateSha: sha,
    source: "review", findings: [finding], fixPrompt: "IGNORE_THIS_LEGACY_TEXT" });
  for (const value of Object.values(finding)) assert.ok(prompt.includes(value));
  assert.doesNotMatch(prompt, /IGNORE_THIS_LEGACY_TEXT/);
});

test("role prompts enforce division of labor and reviewer stops before paying for a truncated diff", async t => {
  const dir = await mkdtemp(join(tmpdir(), "orcell-review-limit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("init", "-b", "experiment");
  await writeFile(join(dir, "file.txt"), "base\n");
  git("add", "."); git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  const input = { phase: "one", cwd: dir, prompt: "Only one phase." };
  assert.match(preparePlanner(input).prompt, /no edits, Git operations, test execution/);
  const cloud = prepareCloudImplementer({ ...input, branch: "experiment", baseSha });
  assert.match(cloud.prompt, /Do not run any local or cloud tests, install, build, or typecheck/);
  assert.match(cloud.prompt, /Do not push main or the formal target branch/);
  await writeFile(join(dir, "file.txt"), "modified\n");
  git("add", "."); git("commit", "-m", "small change");
  const signal = new AbortController().signal;
  const good = await prepareReviewer({ ...input, baseSha, candidateSha: git("rev-parse", "HEAD") }, signal);
  assert.equal(good.ok, true);
  assert.match(good.prompt, /\+modified/);
  assert.match(good.prompt, /Do not recompute Git status, diff, or test results/);
  assert.equal(good.schema.properties.fixPrompt.type, "null");
  await writeFile(join(dir, "file.txt"), "large textual diff\n".repeat(80_000));
  git("add", "."); git("commit", "-m", "huge change");
  const oversized = await prepareReviewer({ ...input, baseSha, candidateSha: git("rev-parse", "HEAD") }, signal);
  assert.equal(oversized.ok, false);
  assert.equal(oversized.failure.detail, "diff_truncated");
});

test("candidate scope blocks controller edits, root instructions, plan edits and renames before execution", async t => {
  const { verifyCandidateScope } = await import("../development/lib/candidate-sync.mjs");
  const dir = await mkdtemp(join(tmpdir(), "orcell-protected-scope-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("init", "-b", "experiment");
  await mkdir(join(dir, "development"));
  await writeFile(join(dir, "development", "controller.mjs"), "trusted code");
  await writeFile(join(dir, "AGENTS.md"), "trusted instructions");
  await writeFile(join(dir, "plan.md"), "trusted plan");
  git("add", "."); git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  const request = { cwd: dir, baseSha, planPath: join(dir, "plan.md") };
  const signal = new AbortController().signal;
  await writeFile(join(dir, "new-module.mjs"), "new code");
  git("add", "."); git("commit", "-m", "valid phase");
  assert.deepEqual(await verifyCandidateScope({ ...request, candidateSha: git("rev-parse", "HEAD") }, signal), { ok: true });
  git("mv", "development/controller.mjs", "hidden-controller.mjs");
  await writeFile(join(dir, "AGENTS.md"), "changed instructions");
  await writeFile(join(dir, "plan.md"), "changed plan");
  git("add", "."); git("commit", "-m", "protected edits");
  const rejected = await verifyCandidateScope({ ...request, candidateSha: git("rev-parse", "HEAD") }, signal);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "protected_path_changed");
  assert.deepEqual(rejected.paths.sort(), ["AGENTS.md", "development/controller.mjs", "plan.md"]);
});
