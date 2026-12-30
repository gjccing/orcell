import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as audit from "../development/lib/audit.mjs";
import * as runFiles from "../development/lib/run-files.mjs";
import { bindDevelopmentLog } from "../development/lib/run-log.mjs";

async function withRun(t) {
  const root = await mkdtemp(join(tmpdir(), "orcell-run-files-"));
  const logs = join(root, ".workflow");
  const run = join(logs, "development", "plan", "run-a");
  await mkdir(run, { recursive: true });
  t.after(async () => {
    bindDevelopmentLog(null);
    await rm(root, { recursive: true, force: true });
  });
  return { root, logs, run };
}

test("run files round-trip through JSONL across logs and stay scoped to their run", async (t) => {
  const { logs, run } = await withRun(t);
  const path = join(run, "planner-result.json");
  bindDevelopmentLog(join(logs, "z-first.jsonl"));
  await runFiles.writeFile(path, '{"step":1}');
  bindDevelopmentLog(join(logs, "a-second.jsonl"));
  assert.equal(await runFiles.readFile(path, "utf8"), '{"step":1}');
  await runFiles.writeFile(path, '{\n  "step": 2\n}\n');
  bindDevelopmentLog(null);
  assert.equal(await runFiles.readFile(path, "utf8"), '{\n  "step": 2\n}\n');
  await assert.rejects(runFiles.open(path, "wx"), { code: "EEXIST" });
  await assert.rejects(runFiles.readFile(join(logs, "development", "plan", "run-b", "planner-result.json")), { code: "ENOENT" });
  assert.deepEqual(await readdir(run), []);
});

test("files from older runs remain readable and are left untouched", async (t) => {
  const { run } = await withRun(t);
  const path = join(run, "decisions.json");
  await writeFile(path, '{"entries":[]}');
  assert.equal(await runFiles.readFile(path, "utf8"), '{"entries":[]}');
  await runFiles.writeFile(path, '{"entries":[1]}');
  assert.equal(await runFiles.readFile(path, "utf8"), '{"entries":[1]}');
  assert.equal(await readFile(path, "utf8"), '{"entries":[]}');
});

test("a failed JSONL write fails the audit instead of reporting success", async (t) => {
  const { logs, run } = await withRun(t);
  await mkdir(join(logs, "blocked.jsonl"));
  bindDevelopmentLog(join(logs, "blocked.jsonl"));
  const begun = await audit.beginAuditSession({ enabled: true, directory: join(run, "audit"), invocationId: "planner-1", prompt: "hi" });
  assert.equal(begun.ok, false);
  assert.equal(begun.reason, "audit_write_failed");
});

test("audited secrets are redacted and the redacted audit still verifies", async (t) => {
  const { logs, run } = await withRun(t);
  const previous = process.env.FIXTURE_API_KEY;
  process.env.FIXTURE_API_KEY = "env-credential-value";
  t.after(() => {
    if (previous === undefined) delete process.env.FIXTURE_API_KEY;
    else process.env.FIXTURE_API_KEY = previous;
  });
  const code = "const token: string = readToken(); // token handling";
  const leak = 'env-credential-value Bearer abcdef123456 OPENAI_API_KEY=abcd1234efgh {"password":"hunter2hunter2"}';
  const directory = join(run, "audit");
  const begun = await audit.beginAuditSession({ enabled: true, directory, invocationId: "planner-1", prompt: `${code}\n${leak}` });
  await audit.appendAuditStdout(begun.session, JSON.stringify({ text: leak }) + "\n");
  const written = await audit.finalizeAuditSession(begun.session, {
    complete: true, response: [{ text: leak }], structuredOutput: { prompt: leak, apiKey: "plain" },
  });
  const verified = await audit.verifyAuditReference({ ...written.auditRef, directory });
  assert.equal(verified.ok, true, verified.reason);
  assert.ok(verified.record.prompt.startsWith(code));
  assert.equal(verified.record.structuredOutput.apiKey, "[redacted]");
  JSON.parse(verified.record.stdout);
  assert.doesNotMatch(await readFile(join(logs, "run-a.jsonl"), "utf8"),
    /env-credential-value|abcdef123456|abcd1234efgh|hunter2hunter2/);
});
