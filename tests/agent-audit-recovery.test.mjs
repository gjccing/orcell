import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "./fixtures/run-files.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import {
  CancellationError,
  buildWorkflow,
  runWorkflow,
} from "orcell";

const cursorAdapterPath = join(process.cwd(), "development/steps/cursor.mjs");
const codexAdapterPath = join(process.cwd(), "development/steps/codex.mjs");
const cursorFixture = join(process.cwd(), "tests/fixtures/cursor-agent.mjs");
const codexFixture = join(process.cwd(), "tests/fixtures/codex-agent.mjs");
const cursorAdapter = await import(pathToFileURL(cursorAdapterPath).href);
const codexAdapter = await import(pathToFileURL(codexAdapterPath).href);
const auditApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/audit.mjs")).href
);
const invocationApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/invocation.mjs")).href
);
const recoveryApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/recovery.mjs")).href
);
const lockApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/workspace-lock.mjs")).href
);
const stateApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/run-state.mjs")).href
);
const planApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/plan.mjs")).href
);
const gitApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/git-workspace.mjs")).href
);
const writeApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/git-write.mjs")).href
);
const verifyApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/verify.mjs")).href
);
const processApi = await import(
  pathToFileURL(join(process.cwd(), "development/lib/process.mjs")).href
);
const verifyOk = join(process.cwd(), "tests/fixtures/verify-ok.mjs");

await chmod(cursorFixture, 0o755);
await chmod(codexFixture, 0o755);

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answer"],
  properties: { answer: { type: "string" } },
};

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  }).trim();
}

async function withRepo(run) {
  const root = await mkdtemp(join(tmpdir(), "orcell-audit-"));
  const remote = await mkdtemp(join(tmpdir(), "orcell-audit-remote-"));
  git(remote, ["init", "--bare", "-b", "main"]);
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.name", "Fixture"]);
  git(root, ["config", "user.email", "fixture@example.test"]);
  await writeFile(join(root, "readme.txt"), "base\n");
  await writeFile(join(root, ".gitignore"), ".workflow/\n");
  git(root, ["add", "--", "readme.txt", ".gitignore"]);
  git(root, ["commit", "-m", "base"]);
  git(root, ["remote", "add", "origin", remote]);
  git(root, ["push", "origin", "main"]);
  const identity = await gitApi.resolveWorkspaceIdentity(
    root,
    new AbortController().signal,
  );
  try {
    await run({ root, remote, ...identity });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(remote, { recursive: true, force: true });
  }
}

function planMarkdown() {
  return `# Fixture

## Manifest

\`\`\`json
{
  "planId": "fixture-plan",
  "phases": [
    {
      "phaseId": "fixture.1",
      "goal": "Audit a fixture invocation.",
      "scope": "Local fixtures only.",
      "constraints": "No paid calls.",
      "acceptance": ["The invocation is recorded."]
    }
  ]
}
\`\`\`
`;
}

async function initializeRun(repo) {
  const plan = planApi.parsePlan(planMarkdown());
  const stateRoot = join(repo.root, ".workflow", "development");
  await stateApi.initializeRun({
    stateRoot,
    planId: plan.plan.planId,
    runId: "run-audit",
    plan: plan.plan,
    planHash: plan.hash,
    workspace: repo.canonicalRoot,
    branch: "main",
  });
  return {
    stateRoot,
    planId: plan.plan.planId,
    runId: "run-audit",
    planHash: plan.hash,
  };
}

async function writeXml(directory, name, contents) {
  const file = join(directory, name);
  await writeFile(file, contents);
  return file;
}

function adapterWorkflow(adapterPath) {
  return `<workflow>
    <input name="prompt"/>
    <input name="cwd"/>
    <input name="schema"/>
    <input name="model"/>
    <input name="sessionId"/>
    <input name="audit"/>
    <step id="agent" src=${JSON.stringify(adapterPath)}>
      <input name="prompt"><![CDATA[input.prompt]]></input>
      <input name="cwd"><![CDATA[input.cwd]]></input>
      <input name="schema"><![CDATA[input.schema]]></input>
      <input name="model"><![CDATA[input.model]]></input>
      <input name="sessionId"><![CDATA[input.sessionId]]></input>
      <input name="audit"><![CDATA[input.audit]]></input>
    </step>
    <output><![CDATA[nodes.agent]]></output>
  </workflow>`;
}

async function withAdapters(run) {
  const sourceDirectory = await mkdtemp(join(tmpdir(), "orcell-audit-src-"));
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-audit-out-"));
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "orcell-audit-fix-"));
  const auditDirectory = await mkdtemp(join(tmpdir(), "orcell-audit-log-"));
  const previous = {
    cursorDir: process.env.ORCELL_CURSOR_FIXTURE_DIR,
    cursorMode: process.env.ORCELL_CURSOR_FIXTURE_MODE,
    cursorOutput: process.env.ORCELL_CURSOR_FIXTURE_OUTPUT,
    codexDir: process.env.ORCELL_CODEX_FIXTURE_DIR,
    codexMode: process.env.ORCELL_CODEX_FIXTURE_MODE,
    retryAt: process.env.ORCELL_CODEX_FIXTURE_RETRY_AT,
  };
  process.env.ORCELL_CURSOR_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_CODEX_FIXTURE_DIR = fixtureDirectory;
  cursorAdapter.setCursorAdapterExecutableForTest(cursorFixture);
  codexAdapter.setCodexAdapterExecutableForTest(codexFixture);
  try {
    const cursorArtifact = await buildWorkflow(
      await writeXml(sourceDirectory, "cursor.xml", adapterWorkflow(cursorAdapterPath)),
      outputDirectory,
    );
    const codexArtifact = await buildWorkflow(
      await writeXml(sourceDirectory, "codex.xml", adapterWorkflow(codexAdapterPath)),
      join(outputDirectory, "codex"),
    );
    await run({
      fixtureDirectory,
      auditDirectory,
      cursorArtifact,
      codexArtifact,
    });
  } finally {
    cursorAdapter.setCursorAdapterExecutableForTest(null);
    codexAdapter.setCodexAdapterExecutableForTest(null);
    restoreEnv("ORCELL_CURSOR_FIXTURE_DIR", previous.cursorDir);
    restoreEnv("ORCELL_CURSOR_FIXTURE_MODE", previous.cursorMode);
    restoreEnv("ORCELL_CURSOR_FIXTURE_OUTPUT", previous.cursorOutput);
    restoreEnv("ORCELL_CODEX_FIXTURE_DIR", previous.codexDir);
    restoreEnv("ORCELL_CODEX_FIXTURE_MODE", previous.codexMode);
    restoreEnv("ORCELL_CODEX_FIXTURE_RETRY_AT", previous.retryAt);
    recoveryApi.setRecoveryClockForTest(null);
    stateApi.setRunStatePersistForTest(null);
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
    await rm(fixtureDirectory, { recursive: true, force: true });
    await rm(auditDirectory, { recursive: true, force: true });
  }
}

function restoreEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

async function writeCompleteAudit(directory, request) {
  await mkdir(directory, { recursive: true });
  const begun = await auditApi.beginAuditSession({
    enabled: true,
    directory,
    invocationId: request.invocationId,
    provider: request.provider,
    workspace: request.workspace,
    prompt: "audit prompt",
    outputSchema: SCHEMA,
  });
  assert.equal(begun.ok, true);
  const written = await auditApi.finalizeAuditSession(begun.session, {
    sessionId: request.sessionId,
    complete: true,
  });
  assert.equal(written.ok, true);
  return written.auditRef;
}

async function launchCount(fixtureDirectory) {
  try {
    const log = await readFile(join(fixtureDirectory, "launches.log"), "utf8");
    return log.trim() === "" ? 0 : log.trim().split("\n").length;
  } catch {
    return 0;
  }
}

test("records the effective Cursor prompt, schema, session and raw response", async () => {
  await withAdapters(async ({ cursorArtifact, auditDirectory, fixtureDirectory }) => {
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "schema-success";
    process.env.ORCELL_CURSOR_FIXTURE_OUTPUT = '{"answer":"ok"}';
    const prompt = "cursor audit prompt";
    const result = await runWorkflow(cursorArtifact.entryPath, {
      prompt,
      cwd: process.cwd(),
      schema: SCHEMA,
      model: "fixture-model",
      sessionId: undefined,
      audit: {
        enabled: true,
        directory: auditDirectory,
        invocationId: "cursor-success",
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.sessionId, "11111111-1111-4111-8111-111111111111");
    assert.equal(typeof result.auditRef.path, "string");
    const loaded = await auditApi.readAuditRecord(result.auditRef.path);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.hash, result.auditRef.hash);
    assert.equal(loaded.record.provider, "cursor");
    assert.equal(loaded.record.model, "fixture-model");
    assert.equal(loaded.record.sessionId, result.sessionId);
    assert.equal(loaded.record.prompt.includes(prompt), true);
    assert.equal(loaded.record.prompt.includes("BEGIN OUTPUT SCHEMA"), true);
    assert.deepEqual(loaded.record.outputSchema, SCHEMA);
    assert.equal(loaded.record.stdout.includes("session_id"), true);
    assert.equal(loaded.record.usage.inputTokens, null);
    assert.equal(loaded.record.usage.cost, null);
    const launch = JSON.parse(
      await readFile(join(fixtureDirectory, "last-launch.json"), "utf8"),
    );
    assert.equal(launch.stdin, loaded.record.prompt);
  });
});

test("records Codex JSONL, usage metadata and confirmed session", async () => {
  await withAdapters(async ({ codexArtifact, auditDirectory }) => {
    process.env.ORCELL_CODEX_FIXTURE_MODE = "text-success";
    const result = await runWorkflow(codexArtifact.entryPath, {
      prompt: "codex audit prompt",
      cwd: process.cwd(),
      schema: undefined,
      model: undefined,
      sessionId: undefined,
      audit: {
        enabled: true,
        directory: auditDirectory,
        invocationId: "codex-success",
      },
    });
    assert.equal(result.ok, true);
    const loaded = await auditApi.readAuditRecord(result.auditRef.path);
    assert.equal(loaded.record.provider, "codex");
    assert.equal(loaded.record.model, null);
    assert.equal(loaded.record.sessionId, "codex-fixture-session");
    assert.equal(loaded.record.prompt, "codex audit prompt");
    assert.equal(loaded.record.stdout.includes("thread.started"), true);
    assert.equal(loaded.record.usage.inputTokens, 1);
    assert.equal(loaded.record.usage.outputTokens, 1);
    assert.equal(loaded.record.usage.cost, null);
  });
});

test("keeps audit records for failure, cancellation, truncation and write failure", async () => {
  await withAdapters(async ({ cursorArtifact, auditDirectory }) => {
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "fail";
    const failed = await runWorkflow(cursorArtifact.entryPath, {
      prompt: "fail prompt",
      cwd: process.cwd(),
      schema: undefined,
      model: undefined,
      sessionId: undefined,
      audit: {
        enabled: true,
        directory: auditDirectory,
        invocationId: "cursor-fail",
      },
    });
    assert.equal(failed.ok, false);
    const failedAudit = await auditApi.readAuditRecord(failed.auditRef.path);
    assert.equal(failedAudit.record.stderr.includes("fixture-secret-stderr"), true);
    assert.equal(failedAudit.record.failure.detail, "nonzero_exit");

    process.env.ORCELL_CURSOR_FIXTURE_MODE = "schema-success";
    const truncated = await runWorkflow(cursorArtifact.entryPath, {
      prompt: "truncate prompt",
      cwd: process.cwd(),
      schema: SCHEMA,
      model: undefined,
      sessionId: undefined,
      audit: {
        enabled: true,
        directory: auditDirectory,
        invocationId: "cursor-trunc",
        maxBytes: 32,
      },
    });
    assert.equal(truncated.ok, false);
    const truncAudit = await auditApi.readAuditRecord(truncated.auditRef.path);
    assert.equal(truncAudit.record.truncated, true);
    assert.equal(truncAudit.record.complete, false);

    process.env.ORCELL_CURSOR_FIXTURE_MODE = "hang";
    const controller = new AbortController();
    const running = runWorkflow(
      cursorArtifact.entryPath,
      {
        prompt: "cancel prompt",
        cwd: process.cwd(),
        schema: undefined,
        model: undefined,
        sessionId: undefined,
        audit: {
          enabled: true,
          directory: auditDirectory,
          invocationId: "cursor-cancel",
        },
      },
      { signal: controller.signal },
    );
    const started = join(process.env.ORCELL_CURSOR_FIXTURE_DIR, "started");
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        await readFile(started);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    controller.abort("stop-audit");
    await assert.rejects(running, (error) => error instanceof CancellationError);
    const cancelAudit = await auditApi.readAuditRecord(
      join(auditDirectory, "cursor-cancel", "record.json"),
    );
    assert.equal(cancelAudit.ok, true);
    assert.equal(cancelAudit.record.failure.kind, "cancelled");

    const blockedDir = join(auditDirectory, "not-a-directory");
    await writeFile(blockedDir, "nope\n");
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "success";
    const before = await launchCount(process.env.ORCELL_CURSOR_FIXTURE_DIR);
    const writeFailed = await runWorkflow(cursorArtifact.entryPath, {
      prompt: "write fail",
      cwd: process.cwd(),
      schema: undefined,
      model: undefined,
      sessionId: undefined,
      audit: {
        enabled: true,
        directory: blockedDir,
        invocationId: "cursor-write-fail",
      },
    });
    assert.equal(writeFailed.ok, false);
    assert.equal(writeFailed.failure.detail, "audit_write_failed");
    assert.equal(await launchCount(process.env.ORCELL_CURSOR_FIXTURE_DIR), before);
  });
});

test("keeps a Codex session after partial output fails", async () => {
  await withAdapters(async ({ codexArtifact, auditDirectory }) => {
    process.env.ORCELL_CODEX_FIXTURE_MODE = "session-then-fail";
    const result = await runWorkflow(codexArtifact.entryPath, {
      prompt: "partial",
      cwd: process.cwd(),
      schema: undefined,
      model: undefined,
      sessionId: undefined,
      audit: {
        enabled: true,
        directory: auditDirectory,
        invocationId: "codex-partial",
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.sessionId, "codex-fixture-session");
    const loaded = await auditApi.readAuditRecord(result.auditRef.path);
    assert.equal(loaded.record.sessionId, "codex-fixture-session");
  });
});

test("rejects a session identity mismatch across provider, session and workspace", async () => {
  assert.equal(
    invocationApi.verifyResumeIdentity({
      provider: "codex",
      sessionProvider: "cursor",
      sessionId: "codex-fixture-session",
      confirmedSessionId: "codex-fixture-session",
      workspace: "/tmp/a",
      sessionWorkspace: "/tmp/a",
    }).reason,
    "provider_mismatch",
  );
  assert.equal(
    invocationApi.verifyResumeIdentity({
      provider: "cursor",
      sessionProvider: "cursor",
      sessionId: "11111111-1111-4111-8111-111111111111",
      confirmedSessionId: "22222222-2222-4222-8222-222222222222",
      workspace: "/tmp/a",
      sessionWorkspace: "/tmp/a",
    }).reason,
    "session_mismatch",
  );
  assert.equal(
    invocationApi.verifyResumeIdentity({
      provider: "codex",
      sessionProvider: "codex",
      sessionId: "codex-fixture-session",
      confirmedSessionId: "codex-fixture-session",
      workspace: "/tmp/a",
      sessionWorkspace: "/tmp/b",
    }).reason,
    "workspace_mismatch",
  );
});

test("saves invocation intent and budget reservation together", async () => {
  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    try {
      await stateApi.updateRun({
        ...state,
        patch: {
          budget: {
            remaining: 2,
            limit: 2,
            maxAttempts: 3,
            usedInvocations: 0,
            reserved: 0,
            usage: invocationApi.emptyUsage(),
          },
        },
      });
      let writes = 0;
      stateApi.setRunStatePersistForTest({
        writeFile: async (handle, contents) => {
          writes += 1;
          if (writes >= 1) {
            throw new Error("fixture intent write failure");
          }
          return handle.writeFile(contents, "utf8");
        },
        rename,
      });
      const failed = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "codex",
          prompt: "reserve",
          actionId: "invoke-1",
        },
        new AbortController().signal,
      );
      assert.equal(failed.ok, false);
      stateApi.setRunStatePersistForTest(null);
      const loaded = await stateApi.loadRun(state);
      assert.equal(loaded.unfinishedIntent, false);
      assert.equal(loaded.state.attempts, 0);
      assert.equal(loaded.state.budget.remaining, 2);
      assert.equal(loaded.state.budget.reserved, 0);

      const prepared = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "codex",
          prompt: "reserve",
          actionId: "invoke-1",
        },
        new AbortController().signal,
      );
      assert.equal(prepared.ok, true);
      assert.equal(prepared.state.pendingAction.status, "intent");
      assert.equal(prepared.state.attempts, 1);
      assert.equal(prepared.state.budget.remaining, 1);
      assert.equal(prepared.state.budget.reserved, 1);
      const blocked = await invocationApi.reconcileInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
        },
        new AbortController().signal,
      );
      assert.equal(blocked.reason, "unfinished_intent");
      assert.equal(blocked.action, "blocked");
    } finally {
      await lock.release();
    }
  });
});

test("does not blindly rerun an interrupted invocation", async () => {
  await withAdapters(async ({ fixtureDirectory }) => {
    await withRepo(async (repo) => {
      const state = await initializeRun(repo);
      const lock = await lockApi.acquireWorkspaceLock({
        cwd: repo.root,
        planId: state.planId,
        runId: state.runId,
      });
      try {
        const prepared = await invocationApi.prepareInvocation(
          {
            cwd: repo.root,
            lockOwnerToken: lock.lock.ownerToken,
            state,
            provider: "cursor",
            prompt: "once",
            actionId: "invoke-once",
          },
          new AbortController().signal,
        );
        assert.equal(prepared.ok, true);
        const again = await invocationApi.prepareInvocation(
          {
            cwd: repo.root,
            lockOwnerToken: lock.lock.ownerToken,
            state,
            provider: "cursor",
            prompt: "once",
            actionId: "invoke-twice",
          },
          new AbortController().signal,
        );
        assert.equal(again.reason, "unfinished_intent");
        const restart = await invocationApi.recheckRestart(
          {
            cwd: repo.root,
            lockOwnerToken: lock.lock.ownerToken,
            state,
          },
          new AbortController().signal,
        );
        assert.equal(restart.reason, "unfinished_intent");
        assert.equal(await launchCount(fixtureDirectory), 0);
      } finally {
        await lock.release();
      }
    });
  });
});

test("classifies quota, rate limit and network recovery without guessing Cursor quota", async () => {
  await withAdapters(async ({ cursorArtifact, codexArtifact }) => {
    process.env.ORCELL_CODEX_FIXTURE_MODE = "quota-short";
    process.env.ORCELL_CODEX_FIXTURE_RETRY_AT = "2026-12-29T08:00:30.000Z";
    const quota = await runWorkflow(codexArtifact.entryPath, {
      prompt: "quota",
      cwd: process.cwd(),
      schema: undefined,
      model: undefined,
      sessionId: undefined,
      audit: undefined,
    });
    assert.equal(quota.failure.kind, "quota_exhausted");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "rate-limit";
    const rate = await runWorkflow(codexArtifact.entryPath, {
      prompt: "rate",
      cwd: process.cwd(),
      schema: undefined,
      model: undefined,
      sessionId: undefined,
      audit: undefined,
    });
    assert.equal(rate.failure.kind, "rate_limited");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "network";
    const network = await runWorkflow(codexArtifact.entryPath, {
      prompt: "network",
      cwd: process.cwd(),
      schema: undefined,
      model: undefined,
      sessionId: undefined,
      audit: undefined,
    });
    assert.equal(network.failure.kind, "network_error");

    process.env.ORCELL_CURSOR_FIXTURE_MODE = "quota-text";
    const cursor = await runWorkflow(cursorArtifact.entryPath, {
      prompt: "cursor quota text",
      cwd: process.cwd(),
      schema: undefined,
      model: undefined,
      sessionId: undefined,
      audit: undefined,
    });
    assert.equal(cursor.failure.kind, "unknown_failure");
  });
});

test("uses a fixture clock for short waits, long waits and unknown recovery", async () => {
  let now = Date.parse("2026-12-29T08:00:00.000Z");
  const sleeps = [];
  recoveryApi.setRecoveryClockForTest({
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });

  const short = recoveryApi.decideRecovery({
    failure: {
      kind: "rate_limited",
      retryAt: "2026-12-29T08:00:20.000Z",
    },
    now,
    shortWaitMs: 60_000,
    attempt: 0,
    maxAttempts: 3,
    safeToRetry: true,
    previousInvocationComplete: true,
  });
  assert.equal(short.action, "wait");
  await recoveryApi.waitForRecovery(
    { waitMs: short.waitMs },
    new AbortController().signal,
  );
  assert.deepEqual(sleeps, [20_000]);

  const long = recoveryApi.decideRecovery({
    failure: {
      kind: "quota_exhausted",
      retryAt: "2026-12-29T10:00:00.000Z",
    },
    now,
    shortWaitMs: 60_000,
    attempt: 0,
    maxAttempts: 3,
  });
  assert.equal(long.action, "pause");
  assert.equal(long.reason, "long_wait");

  const unknown = recoveryApi.decideRecovery({
    failure: { kind: "quota_exhausted", retryAt: null },
    now,
    attempt: 0,
    maxAttempts: 3,
  });
  assert.equal(unknown.action, "pause");
  assert.equal(unknown.reason, "unknown_recovery_time");

  const retry = recoveryApi.decideRecovery({
    failure: { kind: "network_error", retryAt: null },
    safeToRetry: true,
    previousInvocationComplete: true,
    attempt: 1,
    maxAttempts: 3,
  });
  assert.equal(retry.action, "retry");
  assert.equal(retry.waitMs, 2_000);

  const unsafe = recoveryApi.decideRecovery({
    failure: { kind: "network_error", retryAt: null },
    previousInvocationComplete: true,
    attempt: 1,
    maxAttempts: 3,
  });
  assert.equal(unsafe.action, "blocked");

  const limited = recoveryApi.decideRecovery({
    failure: { kind: "network_error", retryAt: null },
    safeToRetry: true,
    previousInvocationComplete: true,
    attempt: 3,
    maxAttempts: 3,
  });
  assert.equal(limited.action, "pause");
  assert.equal(limited.reason, "retry_limit");

  const blocked = recoveryApi.decideRecovery({
    failure: { kind: "unknown_failure", retryAt: null },
    attempt: 0,
    maxAttempts: 3,
  });
  assert.equal(blocked.action, "blocked");
});

test("cancels a recovery wait without busy looping", async () => {
  const controller = new AbortController();
  const waiting = recoveryApi.waitForRecovery(
    { waitMs: 30_000 },
    controller.signal,
  );
  controller.abort("stop-wait");
  await assert.rejects(waiting);
});

test("refuses to release the workspace lock while an agent process group is running", async () => {
  await withRepo(async (repo) => {
    await withAdapters(async ({ cursorArtifact }) => {
      const lock = await lockApi.acquireWorkspaceLock({
        cwd: repo.root,
        planId: "fixture-plan",
        runId: "run-lock",
      });
      process.env.ORCELL_CURSOR_FIXTURE_MODE = "hang";
      const controller = new AbortController();
      const running = runWorkflow(
        cursorArtifact.entryPath,
        {
          prompt: "hold",
          cwd: repo.root,
          schema: undefined,
          model: undefined,
          sessionId: undefined,
          audit: undefined,
        },
        { signal: controller.signal },
      );
      const started = join(process.env.ORCELL_CURSOR_FIXTURE_DIR, "started");
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          await readFile(started);
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      const blocked = await lock.release();
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, "children_running");
      controller.abort("stop-agent");
      await assert.rejects(running, (error) => error instanceof CancellationError);
      const released = await lock.release();
      assert.equal(released.ok, true);
    });
  });
});

test("completeInvocation rejects mismatched, duplicate and git outcomes", async () => {
  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    const signal = new AbortController().signal;
    try {
      await stateApi.updateRun({
        ...state,
        patch: {
          budget: {
            remaining: 2,
            limit: 2,
            maxAttempts: 3,
            usedInvocations: 0,
            reserved: 0,
            usage: invocationApi.emptyUsage(),
          },
        },
      });
      const prepared = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "complete me",
          actionId: "invoke-complete",
        },
        signal,
      );
      assert.equal(prepared.ok, true);
      const promptText = await readFile(prepared.promptRef, "utf8");
      assert.equal(promptText, "complete me");

      const wrongId = await invocationApi.completeInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          actionId: "other-action",
          kind: "agent_invocation",
          provider: "cursor",
          result: "completed",
        },
        signal,
      );
      assert.equal(wrongId.reason, "action_mismatch");

      const wrongProvider = await invocationApi.completeInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          actionId: "invoke-complete",
          kind: "agent_invocation",
          provider: "codex",
          result: "completed",
        },
        signal,
      );
      assert.equal(wrongProvider.reason, "provider_mismatch");

      const auditRef = await writeCompleteAudit(join(repo.root, "audit"), {
        invocationId: "invoke-complete",
        provider: "cursor",
        workspace: repo.root,
        sessionId: "11111111-1111-4111-8111-111111111111",
      });
      const completed = await invocationApi.completeInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          actionId: "invoke-complete",
          kind: "agent_invocation",
          provider: "cursor",
          sessionId: "11111111-1111-4111-8111-111111111111",
          result: "completed",
          auditRef,
        },
        signal,
      );
      assert.equal(completed.ok, true);
      assert.equal(completed.state.budget.usedInvocations, 1);
      assert.equal(completed.state.budget.reserved, 0);

      const duplicate = await invocationApi.completeInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          actionId: "invoke-complete",
          kind: "agent_invocation",
          provider: "cursor",
          result: "completed",
        },
        signal,
      );
      assert.equal(duplicate.reason, "duplicate_outcome");
      const loaded = await stateApi.loadRun(state);
      assert.equal(loaded.state.budget.usedInvocations, 1);

      await stateApi.saveIntent({
        ...state,
        intent: { actionId: "git-stage", kind: "git_stage", logRef: "intent.json" },
      });
      const gitOutcome = await invocationApi.completeInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          actionId: "git-stage",
          kind: "git_stage",
          provider: "cursor",
          result: "completed",
        },
        signal,
      );
      assert.equal(gitOutcome.reason, "action_mismatch");
      const afterGit = await stateApi.loadRun(state);
      assert.equal(afterGit.unfinishedIntent, true);
      assert.equal(afterGit.state.pendingAction.kind, "git_stage");
    } finally {
      await lock.release();
    }
  });
});

test("changing provider clears the previous session identity", async () => {
  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    const signal = new AbortController().signal;
    try {
      await stateApi.updateRun({
        ...state,
        patch: {
          agent: "cursor",
          sessionId: "11111111-1111-4111-8111-111111111111",
        },
      });
      const prepared = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "codex",
          prompt: "switch provider",
          actionId: "invoke-switch",
        },
        signal,
      );
      assert.equal(prepared.ok, true);
      assert.equal(prepared.state.agent, "codex");
      assert.equal(prepared.state.sessionId, null);
    } finally {
      await lock.release();
    }
  });
});

test("persists audit prompt before launch and verifies audit references", async () => {
  await withAdapters(async ({ cursorArtifact, auditDirectory }) => {
    const begun = await auditApi.beginAuditSession({
      enabled: true,
      directory: auditDirectory,
      invocationId: "prelaunch",
      provider: "cursor",
      workspace: process.cwd(),
      prompt: "prompt before launch",
      outputSchema: SCHEMA,
    });
    assert.equal(begun.ok, true);
    const prompt = await readFile(join(auditDirectory, "prelaunch", "prompt.txt"), "utf8");
    assert.equal(prompt, "prompt before launch");
    const schema = JSON.parse(
      await readFile(join(auditDirectory, "prelaunch", "schema.json"), "utf8"),
    );
    assert.deepEqual(schema, SCHEMA);
    const early = await auditApi.readAuditRecord(
      join(auditDirectory, "prelaunch", "record.json"),
    );
    assert.equal(early.record.complete, false);

    process.env.ORCELL_CURSOR_FIXTURE_MODE = "success";
    const result = await runWorkflow(cursorArtifact.entryPath, {
      prompt: "verify ref",
      cwd: process.cwd(),
      schema: undefined,
      model: undefined,
      sessionId: undefined,
      audit: {
        enabled: true,
        directory: auditDirectory,
        invocationId: "cursor-ref",
      },
    });
    const verified = await auditApi.verifyAuditReference({
      path: result.auditRef.path,
      hash: result.auditRef.hash,
      invocationId: "cursor-ref",
      directory: auditDirectory,
    });
    assert.equal(verified.ok, true);
    const badHash = await auditApi.verifyAuditReference({
      path: result.auditRef.path,
      hash: "0".repeat(64),
      invocationId: "cursor-ref",
      directory: auditDirectory,
    });
    assert.equal(badHash.reason, "audit_hash_mismatch");
    const badId = await auditApi.verifyAuditReference({
      path: result.auditRef.path,
      hash: result.auditRef.hash,
      invocationId: "other-id",
      directory: auditDirectory,
    });
    assert.equal(badId.reason, "audit_identity_mismatch");
  });
});

test("accepts an audit path through a symlinked temp root and rejects an escaped path", async () => {
  const realRoot = await mkdtemp(join(tmpdir(), "orcell-audit-real-"));
  const aliasParent = await mkdtemp(join(tmpdir(), "orcell-audit-alias-"));
  const aliasRoot = join(aliasParent, "audit-root");
  const outside = await mkdtemp(join(tmpdir(), "orcell-audit-outside-"));
  try {
    await symlink(realRoot, aliasRoot);
    const complete = await writeCompleteAudit(aliasRoot, {
      invocationId: "symlink-root",
      provider: "cursor",
      workspace: process.cwd(),
      sessionId: null,
    });
    const verified = await auditApi.verifyAuditReference({
      path: complete.path,
      hash: complete.hash,
      invocationId: "symlink-root",
      directory: aliasRoot,
    });
    assert.equal(verified.ok, true, verified.reason);
    assert.equal(verified.path, await realpath(complete.path));

    const escaped = await writeCompleteAudit(outside, {
      invocationId: "symlink-escape",
      provider: "cursor",
      workspace: process.cwd(),
      sessionId: null,
    });
    const rejected = await auditApi.verifyAuditReference({
      path: escaped.path,
      hash: escaped.hash,
      invocationId: "symlink-escape",
      directory: aliasRoot,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "invalid_audit_ref");

    await symlink(outside, join(realRoot, "escape-dir"));
    const escapedThroughRoot = await auditApi.verifyAuditReference({
      path: join(aliasRoot, "escape-dir", "symlink-escape", "record.json"),
      hash: escaped.hash,
      invocationId: "symlink-escape",
      directory: aliasRoot,
    });
    assert.equal(escapedThroughRoot.ok, false);
    assert.equal(escapedThroughRoot.reason, "invalid_audit_ref");

    const linkPath = join(aliasRoot, "symlink-root", "alias-record.json");
    await symlink(complete.path, linkPath);
    const linked = await auditApi.verifyAuditReference({
      path: linkPath,
      hash: complete.hash,
      invocationId: "symlink-root",
      directory: aliasRoot,
    });
    assert.equal(linked.ok, false);
    assert.equal(linked.reason, "invalid_audit_ref");
  } finally {
    await rm(aliasParent, { recursive: true, force: true });
    await rm(realRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("rejects illegal recovery waits and rechecks restart identity", async () => {
  const invalid = await recoveryApi.waitForRecovery(
    { waitMs: Number.POSITIVE_INFINITY },
    new AbortController().signal,
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, "invalid_wait");

  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    const signal = new AbortController().signal;
    try {
      const missing = await invocationApi.recheckRestart(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
        },
        signal,
      );
      assert.equal(missing.ok, false);
      assert.equal(missing.reason, "blocked");

      const prepared = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "restart evidence",
          actionId: "invoke-restart",
        },
        signal,
      );
      assert.equal(prepared.ok, true);
      const auditDirectory = await mkdtemp(join(tmpdir(), "orcell-restart-audit-"));
      const auditRef = await writeCompleteAudit(auditDirectory, {
        invocationId: "invoke-restart",
        provider: "cursor",
        workspace: repo.root,
        sessionId: null,
      });
      const completed = await invocationApi.completeInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          actionId: "invoke-restart",
          kind: "agent_invocation",
          provider: "cursor",
          result: "completed",
          auditRef,
        },
        signal,
      );
      assert.equal(completed.ok, true);

      const ok = await invocationApi.recheckRestart(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
        },
        signal,
      );
      assert.equal(ok.ok, true);

      await writeFile(join(repo.root, "dirty.txt"), "changed\n");
      const changed = await invocationApi.recheckRestart(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
        },
        signal,
      );
      assert.equal(changed.ok, false);
      assert.equal(changed.reason, "blocked");
      assert.equal(changed.detail, "workspace_changed");
      await rm(auditDirectory, { recursive: true, force: true });
    } finally {
      await lock.release();
    }
  });
});

test("does not report recovery success when checkpoint persistence fails", async () => {
  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    stateApi.setRunStatePersistForTest({
      writeFile: async () => {
        throw new Error("fixture recovery write failure");
      },
      rename,
    });
    const applied = await invocationApi.applyRecoveryDecision({
      state,
      recovery: {
        failure: { kind: "unknown_failure", retryAt: null },
        attempt: 0,
        maxAttempts: 1,
      },
    });
    stateApi.setRunStatePersistForTest(null);
    assert.equal(applied.ok, false);
    const loaded = await stateApi.loadRun(state);
    assert.equal(loaded.state.status, "initialized");
  });
});

test("does not treat failed or missing audit files as complete evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orcell-audit-integrity-"));
  try {
    const begun = await auditApi.beginAuditSession({
      enabled: true,
      directory,
      invocationId: "integrity-1",
      provider: "cursor",
      workspace: process.cwd(),
      prompt: "integrity prompt",
      outputSchema: SCHEMA,
    });
    assert.equal(begun.ok, true);
    await begun.session.stdoutHandle.close();
    const appended = await auditApi.appendAuditStdout(begun.session, "chunk");
    assert.equal(appended.ok, false);
    const written = await auditApi.finalizeAuditSession(begun.session, {
      complete: true,
    });
    assert.equal(written.ok, true);
    const loaded = await auditApi.readAuditRecord(written.auditRef.path);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.record.complete, false);
    const verifiedWrite = await auditApi.verifyAuditReference({
      path: written.auditRef.path,
      hash: written.auditRef.hash,
      invocationId: "integrity-1",
    });
    assert.equal(verifiedWrite.ok, false);
    assert.equal(verifiedWrite.reason, "audit_incomplete");

    const complete = await writeCompleteAudit(directory, {
      invocationId: "integrity-2",
      provider: "cursor",
      workspace: process.cwd(),
      sessionId: null,
    });
    await writeFile(join(directory, "integrity-2", "schema.json"), "{}\n");
    const schemaMismatch = await auditApi.verifyAuditReference({
      path: complete.path,
      hash: complete.hash,
      invocationId: "integrity-2",
    });
    assert.equal(schemaMismatch.reason, "audit_hash_mismatch");

    const partial = await writeCompleteAudit(directory, {
      invocationId: "integrity-3",
      provider: "cursor",
      workspace: process.cwd(),
      sessionId: null,
    });
    await unlink(join(directory, "integrity-3", "stdout.log"));
    const missing = await auditApi.verifyAuditReference({
      path: partial.path,
      hash: partial.hash,
      invocationId: "integrity-3",
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "audit_incomplete");
    const readable = await auditApi.readAuditRecord(partial.path);
    assert.equal(readable.ok, true);
    assert.equal(readable.readable, true);
    assert.equal(readable.verified, false);
    assert.equal(readable.record.complete, false);
    assert.equal(readable.record.prompt, "audit prompt");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects foreign audit references and unconfirmed resume sessions", async () => {
  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    const signal = new AbortController().signal;
    try {
      await stateApi.updateRun({
        ...state,
        patch: {
          agent: "cursor",
          sessionId: "11111111-1111-4111-8111-111111111111",
        },
      });
      const prepared = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "resume me",
          actionId: "invoke-resume",
        },
        signal,
      );
      assert.equal(prepared.ok, true);

      const foreign = await writeCompleteAudit(join(repo.root, "audit"), {
        invocationId: "other-invoke",
        provider: "cursor",
        workspace: repo.root,
        sessionId: "11111111-1111-4111-8111-111111111111",
      });
      const foreignComplete = await invocationApi.completeInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          actionId: "invoke-resume",
          kind: "agent_invocation",
          provider: "cursor",
          sessionId: "11111111-1111-4111-8111-111111111111",
          result: "completed",
          auditRef: foreign,
        },
        signal,
      );
      assert.equal(foreignComplete.reason, "audit_identity_mismatch");

      const matching = await writeCompleteAudit(join(repo.root, "audit"), {
        invocationId: "invoke-resume",
        provider: "cursor",
        workspace: repo.root,
        sessionId: "22222222-2222-4222-8222-222222222222",
      });
      const sessionMismatch = await invocationApi.completeInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          actionId: "invoke-resume",
          kind: "agent_invocation",
          provider: "cursor",
          sessionId: "22222222-2222-4222-8222-222222222222",
          result: "completed",
          auditRef: matching,
        },
        signal,
      );
      assert.equal(sessionMismatch.reason, "session_mismatch");
    } finally {
      await lock.release();
    }
  });
});

test("applies retry limits and persisted evidence to the wait path", async () => {
  const unsafeWait = recoveryApi.decideRecovery({
    failure: {
      kind: "rate_limited",
      retryAt: "2026-12-29T08:00:20.000Z",
    },
    now: Date.parse("2026-12-29T08:00:00.000Z"),
    shortWaitMs: 60_000,
    attempt: 0,
    maxAttempts: 3,
  });
  assert.equal(unsafeWait.action, "blocked");

  const limitedWait = recoveryApi.decideRecovery({
    failure: {
      kind: "rate_limited",
      retryAt: "2026-12-29T08:00:20.000Z",
    },
    now: Date.parse("2026-12-29T08:00:00.000Z"),
    shortWaitMs: 60_000,
    attempt: 3,
    maxAttempts: 3,
    safeToRetry: true,
    previousInvocationComplete: true,
  });
  assert.equal(limitedWait.action, "pause");
  assert.equal(limitedWait.reason, "retry_limit");

  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    try {
      const applied = await invocationApi.applyRecoveryDecision({
        cwd: repo.root,
        lockOwnerToken: lock.lock.ownerToken,
        state,
        recovery: {
          failure: {
            kind: "rate_limited",
            retryAt: "2026-12-29T08:00:20.000Z",
          },
          now: Date.parse("2026-12-29T08:00:00.000Z"),
          shortWaitMs: 60_000,
          attempt: 0,
          maxAttempts: 3,
          safeToRetry: true,
          previousInvocationComplete: true,
        },
      });
      assert.equal(applied.ok, false);
      assert.equal(applied.action, "blocked");
    } finally {
      await lock.release();
    }
  });
});

test("keeps interrupted audit files readable without treating them as verified evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orcell-audit-partial-"));
  try {
    const begun = await auditApi.beginAuditSession({
      enabled: true,
      directory,
      invocationId: "partial-read",
      provider: "cursor",
      workspace: process.cwd(),
      prompt: "partial prompt",
      outputSchema: SCHEMA,
    });
    assert.equal(begun.ok, true);
    assert.equal((await auditApi.appendAuditStdout(begun.session, "partial stdout")).ok, true);
    assert.equal((await auditApi.appendAuditStderr(begun.session, "partial stderr")).ok, true);
    const loaded = await auditApi.readAuditRecord(begun.session.recordPath);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.readable, true);
    assert.equal(loaded.verified, false);
    assert.equal(loaded.record.prompt, "partial prompt");
    assert.deepEqual(loaded.record.outputSchema, SCHEMA);
    assert.equal(loaded.record.stdout, "partial stdout");
    assert.equal(loaded.record.stderr, "partial stderr");
    const verified = await auditApi.verifyAuditReference({
      path: begun.session.recordPath,
      invocationId: "partial-read",
    });
    assert.equal(verified.ok, false);
    await auditApi.finalizeAuditSession(begun.session, { complete: false });

    const complete = await writeCompleteAudit(directory, {
      invocationId: "hash-mismatch",
      provider: "cursor",
      workspace: process.cwd(),
      sessionId: null,
    });
    await writeFile(join(directory, "hash-mismatch", "stdout.log"), "tampered\n");
    const mismatched = await auditApi.readAuditRecord(complete.path);
    assert.equal(mismatched.ok, true);
    assert.equal(mismatched.verified, false);
    assert.equal(mismatched.record.stdout, "tampered\n");
    const rejected = await auditApi.verifyAuditReference({
      path: complete.path,
      hash: complete.hash,
      invocationId: "hash-mismatch",
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "audit_hash_mismatch");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("does not emit an unhandled rejection when incremental audit writes fail", async () => {
  const rejections = [];
  const onUnhandled = (reason) => {
    rejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const stream = new PassThrough();
    const collected = processApi.collectBounded(stream, 1024, async () => ({
      ok: false,
      reason: "audit_write_failed",
    }));
    stream.write("chunk");
    await new Promise((resolve) => setTimeout(resolve, 20));
    stream.end();
    await assert.rejects(() => collected.done);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("blocks recovery when remote query fails or evidence is rebound", async () => {
  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    const signal = new AbortController().signal;
    try {
      const prepared = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "bind evidence",
          actionId: "invoke-bind",
        },
        signal,
      );
      assert.equal(prepared.ok, true);
      const auditDirectory = await mkdtemp(join(tmpdir(), "orcell-bind-audit-"));
      const auditRef = await writeCompleteAudit(auditDirectory, {
        invocationId: "invoke-bind",
        provider: "cursor",
        workspace: repo.root,
        sessionId: null,
      });
      const completed = await invocationApi.completeInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          actionId: "invoke-bind",
          kind: "agent_invocation",
          provider: "cursor",
          result: "completed",
          auditRef,
        },
        signal,
      );
      assert.equal(completed.ok, true);

      const evidencePath = join(
        state.stateRoot,
        state.planId,
        state.runId,
        "environment-invoke-bind.json",
      );
      const original = JSON.parse(await readFile(evidencePath, "utf8"));
      assert.equal(original.planId, state.planId);
      assert.equal(original.runId, state.runId);
      assert.equal(original.actionId, "invoke-bind");

      await writeFile(join(repo.root, "dirty.txt"), "changed\n");
      const blockedRecovery = await invocationApi.recheckRestart(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
        },
        signal,
      );
      assert.equal(blockedRecovery.ok, false);
      assert.equal(blockedRecovery.reason, "blocked");
      assert.equal(blockedRecovery.detail, "workspace_changed");
      const blockedRetry = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "overwrite evidence",
          actionId: "invoke-overwrite",
          retry: true,
        },
        signal,
      );
      assert.equal(blockedRetry.ok, false);
      assert.equal(blockedRetry.reason, "blocked");
      const preserved = JSON.parse(await readFile(evidencePath, "utf8"));
      assert.equal(preserved.actionId, "invoke-bind");
      assert.equal(preserved.fingerprint, original.fingerprint);

      await unlink(join(repo.root, "dirty.txt"));
      git(repo.root, ["remote", "remove", "origin"]);
      const remoteFailed = await invocationApi.recheckRestart(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
        },
        signal,
      );
      assert.equal(remoteFailed.ok, false);
      assert.equal(remoteFailed.reason, "blocked");
      assert.equal(remoteFailed.detail, "remote_unavailable");

      git(repo.root, ["remote", "add", "origin", repo.remote]);
      const rebound = { ...original, runId: "other-run" };
      await writeFile(evidencePath, `${JSON.stringify(rebound, null, 2)}\n`);
      const mismatched = await invocationApi.recheckRestart(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
        },
        signal,
      );
      assert.equal(mismatched.ok, false);
      assert.equal(mismatched.reason, "blocked");
      await rm(auditDirectory, { recursive: true, force: true });
    } finally {
      await lock.release();
    }
  });
});

function environmentEvidencePath(state, actionId) {
  return join(state.stateRoot, state.planId, state.runId, `environment-${actionId}.json`);
}

async function completePreparedInvocation(repo, lock, state, actionId, provider = "cursor") {
  const auditDirectory = await mkdtemp(join(tmpdir(), "orcell-advance-audit-"));
  try {
    const auditRef = await writeCompleteAudit(auditDirectory, {
      invocationId: actionId,
      provider,
      workspace: repo.root,
      sessionId: null,
    });
    return await invocationApi.completeInvocation(
      {
        cwd: repo.root,
        lockOwnerToken: lock.lock.ownerToken,
        state,
        actionId,
        kind: "agent_invocation",
        provider,
        result: "completed",
        auditRef,
        auditDirectory,
      },
      new AbortController().signal,
    );
  } finally {
    await rm(auditDirectory, { recursive: true, force: true });
  }
}

test("advances to the next authorized invocation after an agent modifies files", async () => {
  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    const signal = new AbortController().signal;
    try {
      const prepared = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "implement changes",
          actionId: "invoke-implement",
        },
        signal,
      );
      assert.equal(prepared.ok, true);
      const original = JSON.parse(
        await readFile(environmentEvidencePath(state, "invoke-implement"), "utf8"),
      );

      await writeFile(join(repo.root, "readme.txt"), "agent edit\n");
      const completed = await completePreparedInvocation(
        repo,
        lock,
        state,
        "invoke-implement",
      );
      assert.equal(completed.ok, true);

      const next = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "continue after authorized edits",
          actionId: "invoke-next",
        },
        signal,
      );
      assert.equal(next.ok, true);
      const preserved = JSON.parse(
        await readFile(environmentEvidencePath(state, "invoke-implement"), "utf8"),
      );
      const advanced = JSON.parse(
        await readFile(environmentEvidencePath(state, "invoke-next"), "utf8"),
      );
      assert.equal(preserved.fingerprint, original.fingerprint);
      assert.equal(preserved.actionId, "invoke-implement");
      assert.equal(advanced.actionId, "invoke-next");
      assert.notEqual(advanced.fingerprint, original.fingerprint);
    } finally {
      await lock.release();
    }
  });
});

test("advances to the reviewer invocation after an authorized git commit", async () => {
  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    const signal = new AbortController().signal;
    try {
      const prepared = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "implement before commit",
          actionId: "invoke-before-commit",
        },
        signal,
      );
      assert.equal(prepared.ok, true);
      await writeFile(join(repo.root, "work.txt"), "candidate\n");
      const completed = await completePreparedInvocation(
        repo,
        lock,
        state,
        "invoke-before-commit",
      );
      assert.equal(completed.ok, true);
      const implementerEvidence = JSON.parse(
        await readFile(environmentEvidencePath(state, "invoke-before-commit"), "utf8"),
      );

      const staged = await writeApi.runAuthorizedGitWrite(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          planId: state.planId,
          runId: state.runId,
          expectedHead: git(repo.root, ["rev-parse", "HEAD"]),
          kind: "git_stage",
          actionId: "stage-review",
          files: ["work.txt"],
          state,
          authorization: {
            granted: true,
            workspace: repo.canonicalRoot,
            branch: "main",
            baseSha: git(repo.root, ["rev-parse", "HEAD"]),
            allowedFiles: ["work.txt"],
            remote: "origin",
            remoteBranch: "main",
            operations: ["stage", "commit", "push"],
          },
        },
        signal,
      );
      assert.equal(staged.ok, true);

      const verified = await verifyApi.runVerification(
        {
          cwd: repo.root,
          logDirectory: join(repo.root, ".workflow", "verify-review"),
          commands: [{ executable: process.execPath, args: [verifyOk] }],
        },
        signal,
      );
      assert.equal(verified.ok, true);
      const committed = await writeApi.runAuthorizedGitWrite(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          planId: state.planId,
          runId: state.runId,
          expectedHead: git(repo.root, ["rev-parse", "HEAD"]),
          kind: "git_commit",
          actionId: "commit-review",
          message: "candidate",
          evidence: verified.evidence,
          state,
          authorization: {
            granted: true,
            workspace: repo.canonicalRoot,
            branch: "main",
            baseSha: implementerEvidence.headSha,
            allowedFiles: ["work.txt"],
            remote: "origin",
            remoteBranch: "main",
            operations: ["stage", "commit", "push"],
          },
        },
        signal,
      );
      assert.equal(committed.ok, true);
      assert.notEqual(committed.candidateSha, implementerEvidence.headSha);

      const reviewer = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "codex",
          prompt: "review candidate",
          actionId: "invoke-reviewer",
        },
        signal,
      );
      assert.equal(reviewer.ok, true);
      const preserved = JSON.parse(
        await readFile(environmentEvidencePath(state, "invoke-before-commit"), "utf8"),
      );
      const reviewerEvidence = JSON.parse(
        await readFile(environmentEvidencePath(state, "invoke-reviewer"), "utf8"),
      );
      assert.equal(preserved.headSha, implementerEvidence.headSha);
      assert.equal(preserved.fingerprint, implementerEvidence.fingerprint);
      assert.equal(reviewerEvidence.actionId, "invoke-reviewer");
      assert.equal(reviewerEvidence.headSha, committed.candidateSha);
    } finally {
      await lock.release();
    }
  });
});

test("blocks recovery when the workspace has unexpected modifications", async () => {
  await withRepo(async (repo) => {
    const state = await initializeRun(repo);
    const lock = await lockApi.acquireWorkspaceLock({
      cwd: repo.root,
      planId: state.planId,
      runId: state.runId,
    });
    const signal = new AbortController().signal;
    try {
      const prepared = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "recover me",
          actionId: "invoke-recover",
        },
        signal,
      );
      assert.equal(prepared.ok, true);
      const completed = await completePreparedInvocation(
        repo,
        lock,
        state,
        "invoke-recover",
      );
      assert.equal(completed.ok, true);
      const original = JSON.parse(
        await readFile(environmentEvidencePath(state, "invoke-recover"), "utf8"),
      );

      await writeFile(join(repo.root, "unexpected.txt"), "tampered\n");
      const recovered = await invocationApi.recheckRestart(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
        },
        signal,
      );
      assert.equal(recovered.ok, false);
      assert.equal(recovered.reason, "blocked");
      assert.equal(recovered.detail, "workspace_changed");

      const retry = await invocationApi.prepareInvocation(
        {
          cwd: repo.root,
          lockOwnerToken: lock.lock.ownerToken,
          state,
          provider: "cursor",
          prompt: "retry after tamper",
          actionId: "invoke-retry",
          retry: true,
        },
        signal,
      );
      assert.equal(retry.ok, false);
      assert.equal(retry.reason, "blocked");
      assert.equal(retry.detail, "workspace_changed");
      const preserved = JSON.parse(
        await readFile(environmentEvidencePath(state, "invoke-recover"), "utf8"),
      );
      assert.equal(preserved.fingerprint, original.fingerprint);
      await assert.rejects(
        readFile(environmentEvidencePath(state, "invoke-retry"), "utf8"),
      );
    } finally {
      await lock.release();
    }
  });
});
