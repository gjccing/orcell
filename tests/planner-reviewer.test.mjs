import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildWorkflow, runWorkflow } from "orcell";

const adapterPath = join(process.cwd(), "development/steps/codex.mjs");
const adapterUrl = pathToFileURL(adapterPath).href;
const roleStepPath = join(process.cwd(), "tests/fixtures/role-step.mjs");
const fixturePath = join(process.cwd(), "tests/fixtures/codex-agent.mjs");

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
  const dir = await mkdtemp(join(tmpdir(), "orcell-role-repo-"));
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
    join(process.cwd(), ".workflow", "orcell-role-src-"),
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-role-out-"));
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "orcell-role-fix-"));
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

function roleWorkflowXml() {
  return `<workflow>
    <input name="role"/>
    <input name="phase"/>
    <input name="prompt"/>
    <input name="cwd"/>
    <input name="baseSha"/>
    <input name="candidateSha"/>
    <step id="role" src=${JSON.stringify(roleStepPath)}>
      <input name="role"><![CDATA[input.role]]></input>
      <input name="phase"><![CDATA[input.phase]]></input>
      <input name="prompt"><![CDATA[input.prompt]]></input>
      <input name="cwd"><![CDATA[input.cwd]]></input>
      <input name="baseSha"><![CDATA[input.baseSha]]></input>
      <input name="candidateSha"><![CDATA[input.candidateSha]]></input>
    </step>
    <output><![CDATA[nodes.role]]></output>
  </workflow>`;
}

async function buildRoleWorkflow(sourceDirectory, outputDirectory) {
  const sourcePath = await writeXml(sourceDirectory, "role.xml", roleWorkflowXml());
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

function plannerInput(prompt = "Plan the assigned phase.") {
  return {
    role: "planner",
    phase: "10.5.7",
    prompt,
    cwd: process.cwd(),
    baseSha: undefined,
    candidateSha: undefined,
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

test("returns a structured planner prompt and decision request", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildRoleWorkflow(sourceDirectory, outputDirectory);
    const ready = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(ready.ok, true);
    assert.equal(ready.output.status, "ready");
    assert.equal(ready.output.prompt, "Implement the assigned phase.");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "planner-decision";
    const decision = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(decision.ok, true);
    assert.equal(decision.output.status, "decision_request");
    assert.equal(decision.output.decision.options.length, 2);
    assert.equal(await launchCount(fixtureDirectory), 2);
  });
});

test("returns PASS, CHANGES_REQUESTED and BLOCKED reviewer verdicts", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
    reviewRepo,
  }) => {
    const artifact = await buildRoleWorkflow(sourceDirectory, outputDirectory);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
    const passed = await runWorkflow(artifact.entryPath, reviewerInput(reviewRepo));
    assert.equal(passed.ok, true);
    assert.equal(passed.output.verdict, "PASS");
    assert.equal(passed.output.baseSha, reviewRepo.baseSha);
    assert.equal(passed.output.candidateSha, reviewRepo.candidateSha);

    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.stdin.includes(reviewRepo.marker), true);
    assert.equal(launch.stdin.includes("development/roles/reviewer.md"), true);
    assert.equal(launch.stdin.includes("Do not execute project code or tests."), true);

    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-changes";
    const changes = await runWorkflow(artifact.entryPath, reviewerInput(reviewRepo));
    assert.equal(changes.ok, true);
    assert.equal(changes.output.verdict, "CHANGES_REQUESTED");
    assert.equal(typeof changes.output.fixPrompt, "string");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "review-blocked";
    const blocked = await runWorkflow(artifact.entryPath, reviewerInput(reviewRepo));
    assert.equal(blocked.ok, true);
    assert.equal(blocked.output.verdict, "BLOCKED");
  });
});

test("rejects illegal structured output, mismatches and contradictory role states", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    reviewRepo,
  }) => {
    const artifact = await buildRoleWorkflow(sourceDirectory, outputDirectory);

    for (const mode of [
      "illegal-verdict",
      "missing-field",
      "extra-field",
      "wrong-type",
      "sha-number",
      "pass-with-findings",
      "pass-with-fix-prompt",
      "pass-with-reason",
      "changes-without-findings",
    ]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(artifact.entryPath, reviewerInput(reviewRepo));
      assert.equal(result.ok, false);
    }

    process.env.ORCELL_CODEX_FIXTURE_MODE = "sha-mismatch";
    const sha = await runWorkflow(artifact.entryPath, reviewerInput(reviewRepo));
    assert.equal(sha.ok, false);
    assert.equal(sha.failure.detail, "scope_mismatch");

    process.env.ORCELL_CODEX_FIXTURE_MODE = "phase-mismatch";
    const phase = await runWorkflow(artifact.entryPath, plannerInput());
    assert.equal(phase.ok, false);
    assert.equal(phase.failure.detail, "scope_mismatch");

    for (const mode of ["planner-ready-with-decision", "planner-decision-with-prompt"]) {
      process.env.ORCELL_CODEX_FIXTURE_MODE = mode;
      const result = await runWorkflow(artifact.entryPath, plannerInput());
      assert.equal(result.ok, false);
      assert.equal(result.failure.detail, "invalid_structured_output");
    }
  });
});

test("does not execute git textconv or fsmonitor and reviews the isolated candidate diff", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    fixtureDirectory,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), "orcell-role-textconv-"));
    try {
      git(dir, ["init"]);
      await writeFile(join(dir, ".gitattributes"), "*.txt diff=probe\n");
      await writeFile(join(dir, "review.txt"), "base-line\n");
      commitAll(dir, "base");
      const baseSha = git(dir, ["rev-parse", "HEAD"]);
      await writeFile(join(dir, "review.txt"), `${DIFF_MARKER}\n`);
      commitAll(dir, "candidate");
      const candidateSha = git(dir, ["rev-parse", "HEAD"]);

      const textconvMarker = join(fixtureDirectory, "textconv-ran");
      const fsmonitorMarker = join(fixtureDirectory, "fsmonitor-ran");
      const textconvScript = join(fixtureDirectory, "textconv.sh");
      const fsmonitorScript = join(fixtureDirectory, "fsmonitor.sh");
      await writeFile(
        textconvScript,
        `#!/bin/sh\nprintf ran > ${JSON.stringify(textconvMarker)}\ncat "$1"\n`,
      );
      await writeFile(
        fsmonitorScript,
        `#!/bin/sh\nprintf ran > ${JSON.stringify(fsmonitorMarker)}\n`,
      );
      await chmod(textconvScript, 0o755);
      await chmod(fsmonitorScript, 0o755);
      git(dir, ["config", "diff.probe.textconv", textconvScript]);
      git(dir, ["config", "core.fsmonitor", fsmonitorScript]);

      const indexPath = join(dir, ".git", "index");
      const before = await stat(indexPath);

      process.env.ORCELL_CODEX_FIXTURE_MODE = "review-pass";
      const artifact = await buildRoleWorkflow(sourceDirectory, outputDirectory);
      const result = await runWorkflow(artifact.entryPath, {
        role: "reviewer",
        phase: "10.5.7",
        prompt: "Review the supplied candidate.",
        cwd: dir,
        baseSha,
        candidateSha,
      });
      assert.equal(result.ok, true);
      const launch = await readLaunch(fixtureDirectory);
      assert.equal(launch.stdin.includes(DIFF_MARKER), true);
      await assert.rejects(() => readFile(textconvMarker));
      await assert.rejects(() => readFile(fsmonitorMarker));
      const after = await stat(indexPath);
      assert.equal(after.mtimeMs, before.mtimeMs);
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
    const artifact = await buildRoleWorkflow(sourceDirectory, outputDirectory);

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
