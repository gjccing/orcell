import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

const BASE_SHA = execFileSync("git", ["rev-parse", "HEAD~1"], {
  encoding: "utf8",
}).trim();
const CANDIDATE_SHA = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();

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
  };
  process.env.ORCELL_CODEX_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-success";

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

function plannerWorkflowXml() {
  return `<workflow>
    <input name="role"/>
    <input name="phase"/>
    <input name="prompt"/>
    <input name="cwd"/>
    <step id="codex" src=${JSON.stringify(adapterPath)}>
      <input name="role"><![CDATA[input.role]]></input>
      <input name="phase"><![CDATA[input.phase]]></input>
      <input name="prompt"><![CDATA[input.prompt]]></input>
      <input name="cwd"><![CDATA[input.cwd]]></input>
    </step>
    <output><![CDATA[nodes.codex]]></output>
  </workflow>`;
}

function reviewerWorkflowXml() {
  return `<workflow>
    <input name="role"/>
    <input name="phase"/>
    <input name="prompt"/>
    <input name="cwd"/>
    <input name="baseSha"/>
    <input name="candidateSha"/>
    <step id="codex" src=${JSON.stringify(adapterPath)}>
      <input name="role"><![CDATA[input.role]]></input>
      <input name="phase"><![CDATA[input.phase]]></input>
      <input name="prompt"><![CDATA[input.prompt]]></input>
      <input name="cwd"><![CDATA[input.cwd]]></input>
      <input name="baseSha"><![CDATA[input.baseSha]]></input>
      <input name="candidateSha"><![CDATA[input.candidateSha]]></input>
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

function plannerInput(prompt = "Plan the assigned phase.") {
  return {
    role: "planner",
    phase: "10.5.7",
    prompt,
    cwd: process.cwd(),
  };
}

function reviewerInput() {
  return {
    role: "reviewer",
    phase: "10.5.7",
    prompt: "Review the supplied candidate.",
    cwd: process.cwd(),
    baseSha: BASE_SHA,
    candidateSha: CANDIDATE_SHA,
  };
}

test("runs the planner through Orcell and returns a structured prompt", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      plannerWorkflowXml(),
    );
    const input = plannerInput();
    const result = await runWorkflow(artifact.entryPath, input);

    assert.equal(result.ok, true);
    assert.equal(result.role, "planner");
    assert.equal(result.phase, "10.5.7");
    assert.equal(result.output.status, "ready");
    assert.equal(result.output.prompt, "Implement the assigned phase.");
    assert.deepEqual(structuredClone(result), result);

    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.cwd, await realpath(process.cwd()));
    assert.equal(launch.argv[0], "exec");
    assert.equal(launch.argv[1], "-");
    assert.equal(launch.argv.includes("--sandbox"), true);
    assert.equal(launch.argv[launch.argv.indexOf("--sandbox") + 1], "read-only");
    assert.equal(launch.argv.includes("workspace-write"), false);
    assert.equal(launch.argv.includes("--dangerously-bypass-approvals-and-sandbox"), false);
    assert.equal(launch.argv.includes("--output-schema"), true);
    assert.equal(launch.stdin.includes(input.prompt), true);
    assert.equal(launch.argv.includes(input.prompt), false);
    assert.equal(await launchCount(fixtureDirectory), 1);
  });
});

test("returns a structured planner decision request", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
  }) => {
    process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-decision";
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      plannerWorkflowXml(),
    );
    const result = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(result.ok, true);
    assert.equal(result.output.status, "decision_request");
    assert.equal(result.output.decision.options.length, 2);
  });
});

test("returns PASS, CHANGES_REQUESTED and BLOCKED reviewer verdicts", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      reviewerWorkflowXml(),
    );

    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
    const passed = await runWorkflow(artifact.entryPath, reviewerInput());
    assert.equal(passed.ok, true);
    assert.equal(passed.output.verdict, "PASS");
    assert.equal(passed.output.baseSha, BASE_SHA);
    assert.equal(passed.output.candidateSha, CANDIDATE_SHA);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-changes";
    const changes = await runWorkflow(artifact.entryPath, reviewerInput());
    assert.equal(changes.ok, true);
    assert.equal(changes.output.verdict, "CHANGES_REQUESTED");
    assert.equal(changes.output.findings[0].location.includes("codex.mjs"), true);
    assert.equal(typeof changes.output.fixPrompt, "string");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-blocked";
    const blocked = await runWorkflow(artifact.entryPath, reviewerInput());
    assert.equal(blocked.ok, true);
    assert.equal(blocked.output.verdict, "BLOCKED");
    assert.equal(blocked.output.reason.includes("unavailable"), true);
  });
});

test("rejects illegal structured output, plain text and empty responses", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      reviewerWorkflowXml(),
    );

    for (const mode of ["illegal-verdict", "plain-text", "empty", "invalid-json"]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(artifact.entryPath, reviewerInput());
      assert.equal(result.ok, false);
      assert.equal(result.failure.kind, "unknown_failure");
      assert.notEqual(result.output?.verdict, "PASS");
    }
  });
});

test("rejects planner phase mismatch and reviewer SHA mismatch", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
  }) => {
    process.env.ORCELL_CODEX_FIXTURE_MODE = "phase-mismatch";
    const planner = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      plannerWorkflowXml(),
    );
    const phaseResult = await runWorkflow(planner.entryPath, plannerInput());
    assert.equal(phaseResult.ok, false);
    assert.equal(phaseResult.failure.detail, "scope_mismatch");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "sha-mismatch";
    const reviewer = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      reviewerWorkflowXml(),
    );
    const shaResult = await runWorkflow(reviewer.entryPath, reviewerInput());
    assert.equal(shaResult.ok, false);
    assert.equal(shaResult.failure.detail, "scope_mismatch");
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
      plannerWorkflowXml(),
    );
    const prompt = "Say \"你好\"\n$(whoami); `id` && echo 'x'|cat";
    const result = await runWorkflow(artifact.entryPath, plannerInput(prompt));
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
      plannerWorkflowXml(),
    );

    process.env.ORCELL_CODEX_FIXTURE_MODE = "quota";
    const quota = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(quota.ok, false);
    assert.equal(quota.failure.kind, "quota_exhausted");
    assert.equal(quota.failure.retryAt, "2026-12-29T00:00:00Z");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "rate-limit";
    const rate = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(rate.ok, false);
    assert.equal(rate.failure.kind, "rate_limited");
    assert.equal(rate.failure.retryAt, "30");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "network";
    const network = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(network.ok, false);
    assert.equal(network.failure.kind, "network_error");
    assert.equal(network.failure.retryAt, null);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "unknown";
    const unknown = await runWorkflow(artifact.entryPath, plannerInput("secret-prompt-value"));
    assert.equal(unknown.ok, false);
    assert.equal(unknown.failure.kind, "unknown_failure");
    assert.equal(JSON.stringify(unknown).includes("secret-prompt-value"), false);
    assert.equal(JSON.stringify(unknown).includes("fixture-secret-stderr"), false);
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
      plannerWorkflowXml(),
    );
    await assert.rejects(() =>
      runWorkflow(artifact.entryPath, { ...plannerInput(), prompt: "   " }),
    );
    await assert.rejects(() =>
      runWorkflow(artifact.entryPath, { ...plannerInput(), cwd: "relative" }),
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
      plannerWorkflowXml(),
    );
    process.env.ORCELL_CODEX_FIXTURE_MODE = "overflow-stdout";
    const stdout = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(stdout.ok, false);
    assert.equal(stdout.failure.detail, "output_limit");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "overflow-stderr";
    const stderr = await runWorkflow(artifact.entryPath, plannerInput());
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
      plannerWorkflowXml(),
    );
    const result = await runWorkflow(artifact.entryPath, plannerInput());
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
      plannerWorkflowXml(),
    );
    const controller = new AbortController();
    const running = runWorkflow(
      artifact.entryPath,
      plannerInput("wait"),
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
      plannerWorkflowXml(),
    );
    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, plannerInput("wait"), {
          signal: AbortSignal.abort("already"),
        }),
      (error) => error instanceof CancellationError,
    );
    assert.equal(await launchCount(fixtureDirectory), 0);
  });
});
