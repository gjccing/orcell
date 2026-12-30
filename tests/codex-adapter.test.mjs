import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import {
  CancellationError,
  buildWorkflow,
  runWorkflow,
} from "orcell";

const adapterPath = join(process.cwd(), "development/steps/codex.mjs");
const adapterUrl = pathToFileURL(adapterPath).href;
const fixturePath = join(process.cwd(), "tests/fixtures/codex-agent.mjs");
const { collectBounded } = await import(adapterUrl);

await chmod(fixturePath, 0o755);

const ARBITRARY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answer"],
  properties: {
    answer: { type: "string" },
  },
};

async function withWorkspace(run) {
  await mkdir(join(process.cwd(), ".workflow"), { recursive: true });
  const sourceDirectory = await mkdtemp(
    join(process.cwd(), ".workflow", "orcell-codex-src-"),
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-codex-out-"));
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "orcell-codex-fix-"));
  const previous = {
    dir: process.env.ORCELL_CODEX_FIXTURE_DIR,
    mode: process.env.ORCELL_CODEX_FIXTURE_MODE,
    output: process.env.ORCELL_CODEX_FIXTURE_OUTPUT,
  };
  process.env.ORCELL_CODEX_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_CODEX_FIXTURE_MODE = "text-success";

  const adapter = await import(adapterUrl);
  adapter.setCodexAdapterExecutableForTest(fixturePath);

  try {
    await run({
      sourceDirectory,
      outputDirectory,
      fixtureDirectory,
      adapter,
    });
  } finally {
    adapter.setCodexAdapterExecutableForTest(null);
    restoreEnv("ORCELL_CODEX_FIXTURE_DIR", previous.dir);
    restoreEnv("ORCELL_CODEX_FIXTURE_MODE", previous.mode);
    restoreEnv("ORCELL_CODEX_FIXTURE_OUTPUT", previous.output);
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
    await rm(fixtureDirectory, { recursive: true, force: true });
  }
}

function restoreEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

async function writeXml(directory, name, contents) {
  const file = join(directory, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return file;
}

function codexWorkflowXml() {
  return `<workflow>
    <input name="prompt"/>
    <input name="cwd"/>
    <input name="schema"/>
    <input name="model"/>
    <input name="sessionId"/>
    <step id="codex" src=${JSON.stringify(adapterPath)}>
      <input name="prompt"><![CDATA[input.prompt]]></input>
      <input name="cwd"><![CDATA[input.cwd]]></input>
      <input name="schema"><![CDATA[input.schema]]></input>
      <input name="model"><![CDATA[input.model]]></input>
      <input name="sessionId"><![CDATA[input.sessionId]]></input>
    </step>
    <output><![CDATA[nodes.codex]]></output>
  </workflow>`;
}

async function buildWorkflowFile(sourceDirectory, outputDirectory, xml) {
  const sourcePath = await writeXml(sourceDirectory, "codex.xml", xml);
  return buildWorkflow(sourcePath, outputDirectory);
}

async function readLaunch(fixtureDirectory) {
  return JSON.parse(
    await readFile(join(fixtureDirectory, "last-launch.json"), "utf8"),
  );
}

async function launchCount(fixtureDirectory) {
  try {
    const log = await readFile(join(fixtureDirectory, "launches.log"), "utf8");
    return log.trim() === "" ? 0 : log.trim().split("\n").length;
  } catch {
    return 0;
  }
}

async function waitForStarted(fixtureDirectory, timeoutMs = 5_000) {
  const started = join(fixtureDirectory, "started");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await readFile(started);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error("fixture did not start");
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

async function waitForProcessExit(pid, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(isProcessAlive(pid), false);
}

async function readFixturePid(fixtureDirectory) {
  const pid = Number(await readFile(join(fixtureDirectory, "pid"), "utf8"));
  assert.equal(Number.isInteger(pid) && pid > 0, true);
  return pid;
}

function agentInput(prompt = "Say hello.") {
  return {
    prompt,
    cwd: process.cwd(),
    schema: undefined,
    model: undefined,
    sessionId: undefined,
  };
}

test("runs the Codex adapter through Orcell and returns generic text", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    const input = agentInput();
    const result = await runWorkflow(artifact.entryPath, input);

    assert.equal(result.ok, true);
    assert.equal(result.text, "plain agent text");
    assert.equal(result.output, "plain agent text");
    assert.equal(result.sessionId, "codex-fixture-session");
    assert.deepEqual(structuredClone(result), result);

    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.cwd, await realpath(process.cwd()));
    assert.equal(launch.argv[0], "exec");
    assert.equal(launch.argv.includes("--sandbox"), true);
    assert.equal(launch.argv[launch.argv.indexOf("--sandbox") + 1], "read-only");
    assert.equal(launch.argv.includes("workspace-write"), false);
    assert.equal(launch.argv.includes("--dangerously-bypass-approvals-and-sandbox"), false);
    assert.equal(launch.argv.includes("--output-schema"), false);
    assert.equal(launch.argv.includes("--ephemeral"), false);
    assert.equal(launch.stdin.includes(input.prompt), true);
    assert.equal(launch.argv.includes(input.prompt), false);
    assert.equal(await launchCount(fixtureDirectory), 1);
  });
});

test("preserves prompt quotes, Unicode, newlines and shell metacharacters", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    const prompt = "Say \"你好\"\n$(whoami); `id` && echo 'x'|cat";
    const result = await runWorkflow(artifact.entryPath, agentInput(prompt));
    assert.equal(result.ok, true);
    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.stdin.includes(prompt), true);
    assert.equal(launch.argv.includes(prompt), false);
  });
});

test("classifies quota, rate-limit, network and unknown failures", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );

    process.env.ORCELL_CODEX_FIXTURE_MODE = "quota";
    const quota = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(quota.ok, false);
    assert.equal(quota.failure.kind, "quota_exhausted");
    assert.equal(quota.failure.retryAt, "2026-12-29T00:00:00Z");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "rate-limit";
    const rate = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(rate.ok, false);
    assert.equal(rate.failure.kind, "rate_limited");
    assert.equal(rate.failure.retryAt, null);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "network";
    const network = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(network.ok, false);
    assert.equal(network.failure.kind, "network_error");
    assert.equal(network.failure.retryAt, null);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "unknown";
    const unknown = await runWorkflow(artifact.entryPath, agentInput("secret-prompt-value"));
    assert.equal(unknown.ok, false);
    assert.equal(unknown.failure.kind, "unknown_failure");
    assert.equal(JSON.stringify(unknown).includes("secret-prompt-value"), false);
    assert.equal(JSON.stringify(unknown).includes("fixture-secret-stderr"), false);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "quota-message";
    const usage = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(usage.ok, false);
    assert.equal(usage.failure.kind, "quota_exhausted");
    assert.equal(usage.failure.detail, "usage_limit_exceeded");
    assert.match(usage.failure.message, /hit your usage limit/);
    assert.match(usage.failure.retryAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "provider-message";
    const provider = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(provider.ok, false);
    assert.equal(provider.failure.kind, "provider_error");
    assert.equal(provider.failure.message, "model overloaded, retry later");
  });
});

test("rejects invalid input before spawn", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    await assert.rejects(() =>
      runWorkflow(artifact.entryPath, { ...agentInput(), prompt: "   " }),
    );
    await assert.rejects(() =>
      runWorkflow(artifact.entryPath, { ...agentInput(), cwd: "relative" }),
    );
    assert.equal(await launchCount(fixtureDirectory), 0);
  });
});

test("fails explicitly when captured output exceeds the bound", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    process.env.ORCELL_CODEX_FIXTURE_MODE = "overflow-stdout";
    const stdout = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(stdout.ok, false);
    assert.equal(stdout.failure.detail, "output_limit");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "overflow-stderr";
    const stderr = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(stderr.ok, false);
    assert.equal(stderr.failure.detail, "output_limit");
  });
});

test("does not treat truncated stdout as success", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
  }) => {
    process.env.ORCELL_CODEX_FIXTURE_MODE = "stream-error";
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    const result = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(result.ok, false);
    assert.equal(result.failure.kind, "unknown_failure");
  });
});

test("collectBounded rejects a close before normal read completion", async () => {
  const stream = new PassThrough();
  const collected = collectBounded(stream, 1024);
  stream.write("partial output");
  stream.destroy();
  await assert.rejects(() => collected.done);
});

test("collectBounded rejects a stream read error", async () => {
  const stream = new PassThrough();
  const collected = collectBounded(stream, 1024);
  stream.write("partial output");
  stream.destroy(new Error("fixture read failure"));
  await assert.rejects(() => collected.done);
});

test("cancels a running fixture without leaving an orphan", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    process.env.ORCELL_CODEX_FIXTURE_MODE = "hang";
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    const controller = new AbortController();
    const running = runWorkflow(
      artifact.entryPath,
      agentInput("wait"),
      { signal: controller.signal },
    );

    await waitForStarted(fixtureDirectory);
    const pid = await readFixturePid(fixtureDirectory);
    controller.abort("stop-codex");

    await assert.rejects(running, (error) => error instanceof CancellationError);
    assert.equal(await launchCount(fixtureDirectory), 1);
    await waitForProcessExit(pid);
  });
});

test("rejects a pre-aborted signal without launching the fixture", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, agentInput("wait"), {
          signal: AbortSignal.abort("already"),
        }),
      (error) => error instanceof CancellationError,
    );
    assert.equal(await launchCount(fixtureDirectory), 0);
  });
});

test("does not treat incomplete JSONL or a previous turn as success", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    for (const mode of [
      "no-turn-completed",
      "partial-jsonl",
      "message-after-failure",
      "previous-turn-complete",
      "plain-text",
      "empty",
      "invalid-json",
    ]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(artifact.entryPath, {
        ...agentInput(),
        schema: ARBITRARY_SCHEMA,
      });
      assert.equal(result.ok, false);
    }
  });
});

test("keeps retryAt as UTC ISO time or null and prefers a later quota failure", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    process.env.ORCELL_CODEX_FIXTURE_MODE = "retry-seconds";
    const before = Date.now();
    const seconds = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(seconds.ok, false);
    assert.equal(seconds.failure.kind, "rate_limited");
    assert.match(
      seconds.failure.retryAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    const delta = Date.parse(seconds.failure.retryAt) - before;
    assert.equal(delta >= 25_000 && delta <= 40_000, true);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "illegal-retry";
    const illegal = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(illegal.ok, false);
    assert.equal(illegal.failure.kind, "quota_exhausted");
    assert.equal(illegal.failure.retryAt, null);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "retry-seconds-overflow";
    const overflow = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(overflow.ok, false);
    assert.equal(overflow.failure.kind, "rate_limited");
    assert.equal(overflow.failure.retryAt, null);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "illegal-utc-date";
    const badDate = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(badDate.ok, false);
    assert.equal(badDate.failure.kind, "quota_exhausted");
    assert.equal(badDate.failure.retryAt, null);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "generic-then-quota";
    const quota = await runWorkflow(artifact.entryPath, agentInput());
    assert.equal(quota.ok, false);
    assert.equal(quota.failure.kind, "quota_exhausted");
    assert.equal(quota.failure.retryAt, "2026-12-29T00:00:00Z");
    assert.equal(JSON.stringify(quota).includes("temporary fixture error"), false);
  });
});

test("fails when the child closes stdin before a large prompt is written", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    process.env.ORCELL_CODEX_FIXTURE_MODE = "close-stdin";
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    const prompt = `secret-prompt-${"x".repeat(512 * 1024)}`;
    let uncaught = null;
    const onUncaught = (error) => {
      uncaught = error;
    };
    process.on("uncaughtException", onUncaught);

    try {
      const result = await runWorkflow(artifact.entryPath, agentInput(prompt));
      assert.equal(result.ok, false);
      assert.equal(result.failure.kind, "unknown_failure");
      assert.equal(JSON.stringify(result).includes("secret-prompt-"), false);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(uncaught, null);
    } finally {
      process.off("uncaughtException", onUncaught);
    }

    const pid = await readFixturePid(fixtureDirectory);
    assert.equal(await launchCount(fixtureDirectory), 1);
    await waitForProcessExit(pid);
  });
});

test("validates an arbitrary caller schema and does not retry a mismatch", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    process.env.ORCELL_CODEX_FIXTURE_MODE = "schema-success";
    process.env.ORCELL_CODEX_FIXTURE_OUTPUT = '{"answer":"ok"}';
    const passed = await runWorkflow(artifact.entryPath, {
      ...agentInput("Return a short answer."),
      schema: ARBITRARY_SCHEMA,
    });
    assert.equal(passed.ok, true);
    assert.deepEqual(passed.output, { answer: "ok" });
    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.argv.includes("--output-schema"), true);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "schema-mismatch";
    const failed = await runWorkflow(artifact.entryPath, {
      ...agentInput("Return a short answer."),
      schema: ARBITRARY_SCHEMA,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.failure.detail, "invalid_structured_output");
    assert.equal(await launchCount(fixtureDirectory), 2);
  });
});

test("rejects an illegal schema before spawn and passes model or resume flags", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    const illegal = await runWorkflow(artifact.entryPath, {
      ...agentInput(),
      schema: { type: "object", unknownKeyword: true },
    });
    assert.equal(illegal.ok, false);
    assert.equal(
      ["invalid_schema", "unsupported_schema"].includes(illegal.failure.detail),
      true,
    );
    assert.equal(await launchCount(fixtureDirectory), 0);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "text-success";
    const resumed = await runWorkflow(artifact.entryPath, {
      ...agentInput(),
      model: "gpt-5",
      sessionId: "codex-fixture-session",
    });
    assert.equal(resumed.ok, true);
    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.argv.includes("-m"), true);
    assert.equal(launch.argv[launch.argv.indexOf("-m") + 1], "gpt-5");
    assert.equal(launch.argv.includes("resume"), true);
    assert.equal(launch.argv[launch.argv.indexOf("resume") + 1], "codex-fixture-session");
    assert.equal(launch.argv.includes("--sandbox"), true);
    assert.equal(launch.argv.indexOf("--sandbox") < launch.argv.indexOf("resume"), true);

    const flagLike = await runWorkflow(artifact.entryPath, {
      ...agentInput(),
      sessionId: "--last",
    });
    assert.equal(flagLike.ok, false);
    assert.equal(flagLike.failure.detail, "unsupported_resume");
    assert.equal(await launchCount(fixtureDirectory), 1);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "session-mismatch";
    const mismatch = await runWorkflow(artifact.entryPath, {
      ...agentInput(),
      sessionId: "codex-fixture-session",
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.failure.detail, "session_mismatch");
    assert.equal(await launchCount(fixtureDirectory), 2);
  });
});

test("isolates caller schemas across invocations", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    const firstSchema = {
      $id: "https://example.test/out",
      type: "object",
      additionalProperties: false,
      required: ["answer"],
      properties: { answer: { type: "string" } },
    };
    const secondSchema = {
      $id: "https://example.test/out",
      type: "object",
      additionalProperties: false,
      required: ["count"],
      properties: { count: { type: "number" } },
    };

    process.env.ORCELL_CODEX_FIXTURE_MODE = "schema-success";
    process.env.ORCELL_CODEX_FIXTURE_OUTPUT = '{"answer":"ok"}';
    const first = await runWorkflow(artifact.entryPath, {
      ...agentInput("Return a short answer."),
      schema: firstSchema,
    });
    assert.equal(first.ok, true);
    assert.deepEqual(first.output, { answer: "ok" });

    process.env.ORCELL_CODEX_FIXTURE_OUTPUT = '{"count":1}';
    const second = await runWorkflow(artifact.entryPath, {
      ...agentInput("Return a count."),
      schema: secondSchema,
    });
    assert.equal(second.ok, true);
    assert.deepEqual(second.output, { count: 1 });

    const leftover = await runWorkflow(artifact.entryPath, {
      ...agentInput("Return a short answer."),
      schema: { $ref: "https://example.test/out" },
    });
    assert.equal(leftover.ok, false);
    assert.equal(
      ["invalid_schema", "unsupported_schema"].includes(leftover.failure.detail),
      true,
    );
    assert.equal(await launchCount(fixtureDirectory), 2);

    for (let index = 0; index < 5; index += 1) {
      process.env.ORCELL_CODEX_FIXTURE_OUTPUT = '{"answer":"ok"}';
      const repeated = await runWorkflow(artifact.entryPath, {
        ...agentInput("Return a short answer."),
        schema: firstSchema,
      });
      assert.equal(repeated.ok, true);
    }
  });
});

test("rejects illegal Codex turn order", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      codexWorkflowXml(),
    );
    for (const mode of [
      "message-outside-turn",
      "duplicate-turn-completed",
      "unfinished-then-next-turn",
    ]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(artifact.entryPath, agentInput());
      assert.equal(result.ok, false);
      assert.equal(result.failure.detail, "invalid_structured_output");
    }
  });
});
