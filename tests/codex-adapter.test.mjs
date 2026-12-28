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

const DIFF_MARKER = "candidate-marker-10.5.7-boundary";

function git(cwd, args) {
  return execFileSync(
    "git",
    ["-C", cwd, "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8" },
  ).trim();
}

function commitAll(cwd, message) {
  git(cwd, ["add", "--", "."]);
  git(cwd, [
    "-c",
    "user.name=Codex Fixture",
    "-c",
    "user.email=codex-fixture@example.test",
    "commit",
    "-m",
    message,
  ]);
}

async function createReviewRepo() {
  const dir = await mkdtemp(join(tmpdir(), "orcell-codex-repo-"));
  git(dir, ["init"]);
  await writeFile(join(dir, "review.txt"), "base-line\n");
  commitAll(dir, "base");
  const baseSha = git(dir, ["rev-parse", "HEAD"]);
  await writeFile(join(dir, "review.txt"), `${DIFF_MARKER}\n`);
  commitAll(dir, "candidate");
  const candidateSha = git(dir, ["rev-parse", "HEAD"]);
  return { dir, baseSha, candidateSha, marker: DIFF_MARKER };
}

async function withWorkspace(run) {
  await mkdir(join(process.cwd(), ".workflow"), { recursive: true });
  const sourceDirectory = await mkdtemp(
    join(process.cwd(), ".workflow", "orcell-codex-src-"),
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-codex-out-"));
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "orcell-codex-fix-"));
  const reviewRepo = await createReviewRepo();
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
      reviewRepo,
      adapter,
    });
  } finally {
    adapter.setCodexAdapterExecutableForTest(null);
    restoreEnv("ORCELL_CODEX_FIXTURE_DIR", previous.dir);
    restoreEnv("ORCELL_CODEX_FIXTURE_MODE", previous.mode);
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
    await rm(fixtureDirectory, { recursive: true, force: true });
    await rm(reviewRepo.dir, { recursive: true, force: true });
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

function reviewerInput(reviewRepo) {
  return {
    role: "reviewer",
    phase: "10.5.7",
    prompt: "Review the supplied candidate.",
    cwd: reviewRepo.dir,
    baseSha: reviewRepo.baseSha,
    candidateSha: reviewRepo.candidateSha,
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
    fixtureDirectory,
    reviewRepo,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      reviewerWorkflowXml(),
    );
    const input = reviewerInput(reviewRepo);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
    const passed = await runWorkflow(artifact.entryPath, input);
    assert.equal(passed.ok, true);
    assert.equal(passed.output.verdict, "PASS");
    assert.equal(passed.output.baseSha, reviewRepo.baseSha);
    assert.equal(passed.output.candidateSha, reviewRepo.candidateSha);

    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.stdin.includes(reviewRepo.marker), true);
    assert.equal(launch.stdin.includes("development/roles/reviewer.md"), true);
    assert.equal(launch.stdin.includes("Do not execute project code or tests."), true);
    assert.equal(launch.cwd, await realpath(reviewRepo.dir));

    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-changes";
    const changes = await runWorkflow(artifact.entryPath, input);
    assert.equal(changes.ok, true);
    assert.equal(changes.output.verdict, "CHANGES_REQUESTED");
    assert.equal(changes.output.findings[0].location.includes("codex.mjs"), true);
    assert.equal(typeof changes.output.fixPrompt, "string");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-blocked";
    const blocked = await runWorkflow(artifact.entryPath, input);
    assert.equal(blocked.ok, true);
    assert.equal(blocked.output.verdict, "BLOCKED");
    assert.equal(blocked.output.reason.includes("unavailable"), true);
  });
});

test("rejects illegal structured output, plain text and empty responses", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    reviewRepo,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      reviewerWorkflowXml(),
    );

    for (const mode of ["illegal-verdict", "plain-text", "empty", "invalid-json"]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(artifact.entryPath, reviewerInput(reviewRepo));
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
    reviewRepo,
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
    const shaResult = await runWorkflow(reviewer.entryPath, reviewerInput(reviewRepo));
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
    assert.equal(rate.failure.retryAt, null);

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

test("rejects missing fields, extra fields, wrong types and SHA coercion", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    reviewRepo,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      reviewerWorkflowXml(),
    );
    const input = reviewerInput(reviewRepo);

    for (const mode of ["missing-field", "extra-field", "wrong-type", "sha-number"]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(artifact.entryPath, input);
      assert.equal(result.ok, false);
      assert.equal(result.failure.detail, "invalid_structured_output");
      assert.notEqual(result.output?.verdict, "PASS");
    }
  });
});

test("rejects contradictory PASS, CHANGES_REQUESTED and planner states", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    reviewRepo,
  }) => {
    const reviewer = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      reviewerWorkflowXml(),
    );
    const planner = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      plannerWorkflowXml(),
    );

    for (const mode of [
      "pass-with-findings",
      "pass-with-fix-prompt",
      "pass-with-reason",
      "changes-without-findings",
    ]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(reviewer.entryPath, reviewerInput(reviewRepo));
      assert.equal(result.ok, false);
      assert.equal(result.failure.detail, "invalid_structured_output");
    }

    for (const mode of ["planner-ready-with-decision", "planner-decision-with-prompt"]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(planner.entryPath, plannerInput());
      assert.equal(result.ok, false);
      assert.equal(result.failure.detail, "invalid_structured_output");
    }
  });
});

test("does not treat incomplete JSONL or an unfinished turn as PASS", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    reviewRepo,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      reviewerWorkflowXml(),
    );
    const input = reviewerInput(reviewRepo);

    for (const mode of ["no-turn-completed", "partial-jsonl", "message-after-failure"]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(artifact.entryPath, input);
      assert.equal(result.ok, false);
      assert.notEqual(result.output?.verdict, "PASS");
    }
  });
});

test("does not execute git textconv and reviews the isolated candidate diff", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), "orcell-codex-textconv-"));
    try {
      git(dir, ["init"]);
      await writeFile(join(dir, ".gitattributes"), "*.txt diff=probe\n");
      await writeFile(join(dir, "review.txt"), "base-line\n");
      commitAll(dir, "base");
      const baseSha = git(dir, ["rev-parse", "HEAD"]);
      await writeFile(join(dir, "review.txt"), `${DIFF_MARKER}\n`);
      commitAll(dir, "candidate");
      const candidateSha = git(dir, ["rev-parse", "HEAD"]);

      const markerPath = join(fixtureDirectory, "textconv-ran");
      const scriptPath = join(fixtureDirectory, "textconv.sh");
      await writeFile(
        scriptPath,
        `#!/bin/sh\nprintf ran > ${JSON.stringify(markerPath)}\ncat "$1"\n`,
      );
      await chmod(scriptPath, 0o755);
      git(dir, ["config", "diff.probe.textconv", scriptPath]);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
      const artifact = await buildWorkflowFile(
        sourceDirectory,
        outputDirectory,
        reviewerWorkflowXml(),
      );
      const result = await runWorkflow(artifact.entryPath, {
        role: "reviewer",
        phase: "10.5.7",
        prompt: "Review the supplied candidate.",
        cwd: dir,
        baseSha,
        candidateSha,
      });
      assert.equal(result.ok, true);
      assert.equal(result.output.verdict, "PASS");

      const launch = await readLaunch(fixtureDirectory);
      assert.equal(launch.stdin.includes(DIFF_MARKER), true);
      await assert.rejects(() => readFile(markerPath));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("fails when the worktree or requested SHA does not match the candidate", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
    reviewRepo,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      reviewerWorkflowXml(),
    );

    await writeFile(join(reviewRepo.dir, "dirty.txt"), "uncommitted\n");
    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
    const dirty = await runWorkflow(artifact.entryPath, reviewerInput(reviewRepo));
    assert.equal(dirty.ok, false);
    assert.equal(dirty.failure.detail, "worktree_mismatch");
    assert.equal(await launchCount(fixtureDirectory), 0);
    assert.equal(await readFile(join(reviewRepo.dir, "dirty.txt"), "utf8"), "uncommitted\n");

    await rm(join(reviewRepo.dir, "dirty.txt"));
    git(reviewRepo.dir, ["checkout", "--detach", reviewRepo.baseSha]);
    const moved = await runWorkflow(artifact.entryPath, reviewerInput(reviewRepo));
    assert.equal(moved.ok, false);
    assert.equal(moved.failure.detail, "worktree_mismatch");
    assert.equal(await launchCount(fixtureDirectory), 0);
    assert.equal(git(reviewRepo.dir, ["rev-parse", "HEAD"]), reviewRepo.baseSha);

    git(reviewRepo.dir, ["checkout", "--detach", reviewRepo.candidateSha]);
    const missing = await runWorkflow(artifact.entryPath, {
      ...reviewerInput(reviewRepo),
      baseSha: "cccccccccccccccccccccccccccccccccccccccc",
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.failure.detail, "diff_unavailable");
    assert.equal(await launchCount(fixtureDirectory), 0);
  });
});

test("keeps retryAt as UTC ISO time or null and prefers a later quota failure", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
  }) => {
    const artifact = await buildWorkflowFile(
      sourceDirectory,
      outputDirectory,
      plannerWorkflowXml(),
    );

    process.env.ORCELL_CODEX_FIXTURE_MODE = "retry-seconds";
    const before = Date.now();
    const seconds = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(seconds.ok, false);
    assert.equal(seconds.failure.kind, "rate_limited");
    assert.match(
      seconds.failure.retryAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    const delta = Date.parse(seconds.failure.retryAt) - before;
    assert.equal(delta >= 25_000 && delta <= 40_000, true);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "illegal-retry";
    const illegal = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(illegal.ok, false);
    assert.equal(illegal.failure.kind, "quota_exhausted");
    assert.equal(illegal.failure.retryAt, null);
    assert.equal(JSON.stringify(illegal).includes("+00:00"), false);
    assert.equal(illegal.failure.detail, "usage_limit_exceeded");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "generic-then-quota";
    const quota = await runWorkflow(artifact.entryPath, plannerInput());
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
      plannerWorkflowXml(),
    );
    const prompt = `secret-prompt-${"x".repeat(512 * 1024)}`;
    let uncaught = null;
    const onUncaught = (error) => {
      uncaught = error;
    };
    process.on("uncaughtException", onUncaught);

    try {
      const result = await runWorkflow(artifact.entryPath, plannerInput(prompt));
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
