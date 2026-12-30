import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadPlan } from "../development/lib/plan.mjs";
import { diagnose, reportConversation } from "../development/lib/workflow-diagnostics.mjs";
import { redactLogValue } from "../development/lib/run-log.mjs";
import { reclassifyStoredFailure } from "../development/lib/provider-failure.mjs";

test("self-hosting plan loads in build order", async () => {
  const result = await loadPlan(fileURLToPath(new URL("../development/plans/self-hosting.md", import.meta.url)));
  assert.equal(result.ok, true);
  assert.deepEqual(result.plan.phases.map(p => p.phaseId), ["selfhost.1", "selfhost.2", "selfhost.3"]);
});

test("stage diagnostics locate failed checks without logging payloads or changing results", async t => {
  const lines = [];
  t.mock.method(console, "error", line => lines.push(line));
  const result = { ok: false, reason: "check_failed", failure: { detail: "PRIVATE" },
    state: { runId: "test-run", currentPhase: "selfhost.1", pendingAction: { actionId: "verify-1" } },
    summary: { excerpt: "src/example.ts(31,4): error TS2322: PRIVATE\n at tests/foo.mjs:24:5" },
    results: [{ status: "failed", exitCode: 1, stderrRef: "check.stderr.log" }] };
  assert.equal(await diagnose("verify", { prompt: "PRIVATE" }, () => result), result);
  const error = new Error("PRIVATE");
  await assert.rejects(diagnose("fix", {}, async () => { throw error; }), e => e === error);
  assert.ok(!lines.join("").includes("PRIVATE"));
  const events = lines.map(line => JSON.parse(line.slice(line.indexOf("{"))));
  assert.deepEqual(events.map(e => e.status), ["started", "stopped", "started", "threw"]);
  assert.equal(events[1].lastActionId, "verify-1");
  assert.equal(events[1].stderrRef, "check.stderr.log");
  assert.deepEqual(events[1].diagnostics, ["example.ts(31,4)", "TS2322", "foo.mjs:24:5"]);
  assert.equal(events[1].phase, "selfhost.1");
  assert.equal(events[3].errorType, "Error");
});

test("stage diagnostics print a usage-limit cause and provider message", async t => {
  const lines = [];
  t.mock.method(console, "error", line => lines.push(line));
  const result = {
    ok: false,
    reason: "unknown_recovery_time",
    failure: {
      kind: "quota_exhausted",
      detail: "usage_limit_exceeded",
      retryAt: "2026-12-30T07:25:00.000Z",
      message: "You’ve hit your usage limit. Try again at 3:25 PM.",
    },
    state: { runId: "test-run", currentPhase: "selfhost.1", pendingAction: { actionId: "planner-1" } },
  };
  assert.equal(await diagnose("planner", {}, () => result), result);
  const stopped = JSON.parse(lines[1].slice(lines[1].indexOf("{")));
  assert.equal(stopped.stage, "planner");
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.reason, "quota_exhausted");
  assert.equal(stopped.retryAt, "2026-12-30T07:25:00.000Z");
  assert.match(stopped.message, /hit your usage limit/);
  assert.match(stopped.message, /3:25 PM/);
});

test("a stored message-only usage limit reclassifies from the original failure time", () => {
  const message = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:25 PM.";
  const classified = reclassifyStoredFailure(
    { kind: "unknown_failure", retryAt: null, detail: "turn_failed" },
    [
      { type: "error", message },
      { type: "turn.failed", error: { message } },
    ],
    "2026-12-30T06:31:28.604Z",
  );
  assert.equal(classified.kind, "quota_exhausted");
  assert.equal(classified.detail, "usage_limit_exceeded");
  assert.match(classified.message, /hit your usage limit/);
  const retry = new Date(classified.retryAt);
  assert.equal(retry.getHours(), 15);
  assert.equal(retry.getMinutes(), 25);
  assert.equal(retry.getTime() > Date.parse("2026-12-30T06:31:28.604Z"), true);
  const later = reclassifyStoredFailure(
    { kind: "unknown_failure", retryAt: null, detail: "turn_failed" },
    [{ type: "turn.failed", error: { message } }],
    "2026-12-30T06:31:28.604Z",
  );
  assert.equal(later.retryAt, classified.retryAt);
});

test("logging failures do not break the controller", async t => {
  t.mock.method(console, "error", () => { throw new Error("unavailable"); });
  assert.equal(await diagnose("planner", {}, () => 42), 42);
});

test("a blocked launch reports the same failure to stderr and JSONL without printing secrets", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const cwd = await mkdtemp(join(tmpdir(), "orcell-self-host-"));
  try {
    const script = fileURLToPath(new URL("../development/self-host.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [script], {
      cwd, encoding: "utf8", timeout: 15000,
      env: { PATH: cwd, CURSOR_API_KEY: "PRIVATE_CURSOR", DISCORD_BOT_TOKEN: "PRIVATE_DISCORD" },
    });
    assert.equal(run.status, 1, run.stderr);
    const path = run.stderr.match(/^Log: (.+)$/m)?.[1];
    assert.ok(path, run.stderr);
    const log = await readFile(path, "utf8");
    const records = log.trim().split("\n").map(line => JSON.parse(line));
    const failed = records.find(event => event.type === "development.stage" && event.stage === "initialize" && (event.status === "stopped" || event.status === "threw"));
    assert.ok(failed, run.stderr);
    assert.ok(typeof failed.reason === "string" || typeof failed.errorType === "string");
    assert.doesNotMatch(JSON.stringify(failed), /Docker|node:24-bookworm/);
    assert.doesNotMatch(run.stdout + run.stderr + log, /PRIVATE_CURSOR|PRIVATE_DISCORD/);
    const stopped = records.find(event => event.type === "workflow.completed" || event.type === "workflow.failed");
    assert.ok(stopped, run.stderr);
    const result = records.find(event => event.type === "development.result");
    assert.equal(result?.output?.ok, false);
    assert.equal(typeof result?.output?.reason, "string");
    assert.equal(records.find(event => event.type === "workflow.input")?.input?.planPath != null, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("development verification no longer requires a Docker image", async () => {
  const verify = await import("../development/lib/verify.mjs");
  assert.equal("checkVerificationSandbox" in verify, false);
  assert.equal("VERIFICATION_IMAGE" in verify, false);
});

test("development log redaction keeps result fields and drops credential values", () => {
  const redacted = redactLogValue({
    ok: false,
    reason: "candidate_sha_unconfirmed",
    apiKey: "PRIVATE_CURSOR",
    settings: { token: "PRIVATE_DISCORD", branch: "experiment/self-hosting" },
    lockOwnerToken: "PRIVATE_LOCK",
    note: "Authorization: Bearer PRIVATE_BEARER",
    usage: { totalTokens: 12 },
  });
  assert.deepEqual(redacted, {
    ok: false,
    reason: "candidate_sha_unconfirmed",
    apiKey: "[redacted]",
    settings: { token: "[redacted]", branch: "experiment/self-hosting" },
    lockOwnerToken: "[redacted]",
    note: "Authorization: Bearer [redacted]",
    usage: { totalTokens: 12 },
  });
});

test("IDE links distinguish local threads from cloud agents and reject malformed IDs", t => {
  const lines = [];
  t.mock.method(console, "error", line => lines.push(line));
  const id = "11111111-1111-4111-8111-111111111111";
  reportConversation("planner", "codex", false, id);
  reportConversation("review", "codex", false, id);
  reportConversation("implement", "cursor", true, "bc-" + id);
  reportConversation("fix", "codex", true, id);
  reportConversation("review", "codex", false, id + "?bad");
  assert.deepEqual(lines, [
    "[Orcell/planner] codex://threads/" + id,
    "[Orcell/review] codex://threads/" + id,
    "[Orcell/implement] cursor://anysphere.cursor-deeplink/background-agent?bcId=bc-" + id,
    "[Orcell/implement] https://cursor.com/agents/bc-" + id,
    "[Orcell/fix] codex resume --cloud " + id,
  ]);
});

test("Cursor rejects a named environment with an unrelated primary repo before launching", async t => {
  const { setCursorCloudTransportForTest } = await import("../development/lib/cloud-cursor.mjs");
  const { default: invoke } = await import("../development/steps/cursor-cloud.mjs");
  const methods = [];
  t.after(() => setCursorCloudTransportForTest(null));
  const repositoryUrl = "https://github.com/gjccing/orcell";
  setCursorCloudTransportForTest({ fetch: async (_url, init) => {
    methods.push(init.method);
    return { ok: true, status: 200, text: async () => JSON.stringify({ items: [{
      id: "env", name: "Orcell", repos: [{ url: repositoryUrl }, { url: "https://github.com/example/other" }],
      repoFile: { url: "https://github.com/example/other", path: "config/environment.json" }
    }] }) };
  } });
  const result = await invoke({ cwd: process.cwd(), apiKey: "fixture", prompt: "test", environmentName: "Orcell", repositoryUrl });
  assert.deepEqual(methods, ["GET"]);
  assert.equal(result.failure.detail, "cursor_repository_mismatch");
});


test("the default self-hosting workflow pins Codex role models and explicitly disables fallback", async () => {
  const { readFile } = await import("node:fs/promises");
  const xml = await readFile(new URL("../development/workflow.xml", import.meta.url), "utf8");
  assert.deepEqual([...xml.matchAll(/<input name="provider"><!\[CDATA\["([^"]+)"\]\]><\/input>/g)].map(match => match[1]), ["codex", "codex", "codex"]);
  for (const [step, model] of [
    ["planner", "gpt-6-luna"],
    ["developer", "gpt-6.3-astra"],
    ["review", "gpt-6.2-sol"],
  ]) {
    const start = xml.indexOf(`<step id="${step}" src="./steps/workflow-stage.mjs">`);
    assert.notEqual(start, -1);
    const block = xml.slice(start, xml.indexOf("</step>", start));
    assert.ok(block.includes(`<input name="model"><![CDATA["${model}"]]></input>`));
  }
  assert.match(xml, /requireCodexCloud: true/);
  assert.match(xml, /protectController: true/);
  assert.match(xml, /<input name="providerSwitch"><!\[CDATA\["wait"\]\]><\/input>/);
  assert.match(xml, /<input name="fallbackProvider"><!\[CDATA\[null\]\]><\/input>/);
  const env = await readFile(new URL("../.env.example", import.meta.url), "utf8");
  assert.match(env, /^ORCELL_CODEX_ENVIRONMENT_ID=$/m);
  assert.doesNotMatch(env, /^CURSOR_API_KEY=/m);
});

test("Codex Cloud preflight requires an ID and CLI capabilities without a paid invocation", async t => {
  const { preflightCodexCloud, setCodexCloudHelpForTest } = await import("../development/lib/cloud-codex.mjs");
  t.after(() => setCodexCloudHelpForTest(null));
  const signal = new AbortController().signal;
  const config = { cwd: process.cwd(), environmentName: "Orcell", executable: "/nonexistent-codex" };
  for (const environmentId of ["", "Orcell", "--help"]) {
    assert.deepEqual(await preflightCodexCloud({ ...config, environmentId }, signal), { ok: false, reason: "environment_id_required" });
  }
  setCodexCloudHelpForTest("codex exec --json resume");
  assert.deepEqual(await preflightCodexCloud({ ...config, environmentId: "fixture-env" }, signal), { ok: false, reason: "cloud_interface_unconfirmed" });
  setCodexCloudHelpForTest("codex exec --cloud --json --env ENV_ID resume");
  assert.deepEqual(await preflightCodexCloud({ ...config, environmentId: "fixture-env" }, signal), { ok: true });
});

test("missing Cloud ID stops initialization before the run or planner is created", async () => {
  const { initializeWorkflow } = await import("../development/lib/workflow-run.mjs");
  const result = await initializeWorkflow({
    cwd: process.cwd(),
    planPath: "development/plans/self-hosting.md",
    settings: { requireCodexCloud: true, codexEnvironmentId: "" },
  });
  assert.deepEqual(result, { ok: false, reason: "environment_id_required" });
});

test("Cloud starts with configured settings and resumes with saved thread settings", async () => {
  const { buildCodexCloudArgs } = await import("../development/lib/cloud-codex.mjs");
  const settings = { model: "test-model", environmentId: "test-env" };
  const common = ["exec", "--cloud", "--json", "--color", "never"];
  assert.deepEqual(buildCodexCloudArgs(settings).args,
    [...common, "--model", settings.model, "--env", settings.environmentId, "-"]);
  const sessionId = "12345678-1234-4321-8123-123456789abc";
  assert.deepEqual(buildCodexCloudArgs({ ...settings, sessionId }).args,
    [...common, "resume", sessionId, "-"]);
});

test("Cloud distinguishes CLI rejection from an incomplete turn without exposing stderr", async t => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { default: invoke } = await import("../development/steps/codex-cloud.mjs");
  const cwd = await mkdtemp(join(tmpdir(), "orcell-cloud-exit-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const executable = join(cwd, "codex");
  const sessionId = "12345678-1234-4321-8123-123456789abc";
  await writeFile(executable, `#!/bin/sh
if [ "$2" = "--help" ]; then echo 'exec --cloud --json --env resume'; exit 0; fi
case "$(cat)" in
  reject) echo "Error: Cloud resume uses the thread's saved environment and model" >&2; exit 1 ;;
  other) echo PRIVATE >&2; exit 2 ;;
esac
`, { mode: 0o755 });
  for (const [prompt, detail] of [
    ["reject", "cloud_resume_model_or_environment_override"],
    ["other", "nonzero_exit"],
    ["empty", "incomplete_turn"],
  ]) {
    const result = await invoke({ cwd, executable, prompt, sessionId, model: "test-model" });
    assert.equal(result.failure.detail, detail);
    assert.equal(result.sessionId, sessionId);
  }
});

test("a legacy incomplete turn needs evidence of a Cloud CLI rejection for controller diagnostics", async () => {
  const { controllerRepairReason } = await import("../development/lib/cloud-codex.mjs");
  const record = { provider: "codex", failure: { kind: "unknown_failure", detail: "incomplete_turn" } };
  assert.equal(controllerRepairReason(record), null);
  record.stderr = "Error: Cloud resume uses the thread's saved environment and model\n";
  assert.equal(controllerRepairReason(record), "cloud_resume_model_or_environment_override");
  assert.equal(controllerRepairReason({ ...record, stdout: '{"type":"turn.started"}' }), null);
});

test("phase scores cannot override missing acceptance evidence or invent usage", async () => {
  const { validChecklist, qualityScore, phaseMetrics, rubric } = await import("../development/lib/phase-quality.mjs");
  const acceptance = ["required behavior"];
  assert.ok(!validChecklist({ status: "ready", checklist: {} }, acceptance));
  const review = { verdict: "PASS", clarification: null, scores: rubric,
    assessment: { A1: { status: "met", evidence: "work.txt and its regression test" } } };
  assert.equal(qualityScore(review, acceptance), 100);
  for (const status of ["unmet", "unclear"]) {
    assert.equal(qualityScore({ ...review, assessment: { A1: { status, evidence: "missing" } } }, acceptance), null);
  }
  assert.equal(qualityScore({ ...review, assessment: { A1: { status: "met", evidence: " " } } }, acceptance), null);
  assert.equal(qualityScore({ ...review, scores: { ...rubric, scope: 36 } }, acceptance), null);
  const record = { invocationId: "planner-1", usage: { inputTokens: 3, outputTokens: 2, cost: 0.1 } };
  assert.equal(phaseMetrics([record]).totalTokens, 5);
  const partial = phaseMetrics([record, { invocationId: "review-1" }]);
  assert.equal(partial.totalTokens, null);
  assert.equal(partial.cost, null);
});
