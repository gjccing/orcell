import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import {
  CancellationError,
  buildWorkflow,
  runWorkflow,
} from "orcell";

const stepPath = join(process.cwd(), "development/steps/ask-human.mjs");
const stepUrl = pathToFileURL(stepPath).href;

async function withWorkspace(run) {
  await mkdir(join(process.cwd(), ".workflow"), { recursive: true });
  const sourceDirectory = await mkdtemp(
    join(process.cwd(), ".workflow", "orcell-human-src-"),
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-human-out-"));
  const stateDirectory = await mkdtemp(join(tmpdir(), "orcell-human-state-"));
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const stderrChunks = [];
  stderr.on("data", (chunk) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  const step = await import(stepUrl);
  step.setAskHumanIoForTest({
    stdin,
    stderr,
    interactive: true,
  });

  try {
    await run({
      sourceDirectory,
      outputDirectory,
      stateDirectory,
      stdin,
      stderrText: () => Buffer.concat(stderrChunks).toString("utf8"),
      step,
    });
  } finally {
    step.setAskHumanIoForTest(null);
    stdin.end();
    stderr.end();
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

async function writeXml(directory, name, contents) {
  const file = join(directory, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return file;
}

function askWorkflowXml() {
  return `<workflow>
    <input name="decisionId"/>
    <input name="phase"/>
    <input name="question"/>
    <input name="options"/>
    <input name="recommendation"/>
    <input name="evidence"/>
    <input name="independentWork"/>
    <input name="statePath"/>
    <step id="ask" src=${JSON.stringify(stepPath)}>
      <input name="decisionId"><![CDATA[input.decisionId]]></input>
      <input name="phase"><![CDATA[input.phase]]></input>
      <input name="question"><![CDATA[input.question]]></input>
      <input name="options"><![CDATA[input.options]]></input>
      <input name="recommendation"><![CDATA[input.recommendation]]></input>
      <input name="evidence"><![CDATA[input.evidence]]></input>
      <input name="independentWork"><![CDATA[input.independentWork]]></input>
      <input name="statePath"><![CDATA[input.statePath]]></input>
    </step>
    <output><![CDATA[nodes.ask]]></output>
  </workflow>`;
}

async function buildAskWorkflow(sourceDirectory, outputDirectory) {
  const sourcePath = await writeXml(sourceDirectory, "ask.xml", askWorkflowXml());
  return buildWorkflow(sourcePath, outputDirectory);
}

function askInput(stateDirectory, overrides = {}) {
  return {
    decisionId: "sandbox-choice",
    phase: "10.5.8",
    question: "Which sandbox should the adapter use?",
    options: ["read-only", "workspace-write"],
    recommendation: "read-only",
    evidence: "Planner and reviewer must not edit the tree.",
    independentWork: "CLI verification is complete.",
    statePath: join(stateDirectory, "decision.json"),
    ...overrides,
  };
}

function promptCount(text) {
  return text.split("Answer:").length - 1;
}

async function waitForPrompt(stderrText, minimumCount = 1, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (promptCount(stderrText()) >= minimumCount) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("question was not displayed");
}

async function readRecord(statePath) {
  return JSON.parse(await readFile(statePath, "utf8"));
}

test("accepts a numbered option and free text through Orcell", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
    stdin,
    stderrText,
  }) => {
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const numbered = runWorkflow(artifact.entryPath, askInput(stateDirectory));
    await waitForPrompt(stderrText);
    stdin.write("1\n");
    const selected = await numbered;
    assert.equal(selected.status, "answered");
    assert.equal(selected.answer, "read-only");
    assert.equal(stderrText().includes("Which sandbox should the adapter use?"), true);
    assert.equal(stderrText().includes("Recommendation: read-only"), true);
    assert.deepEqual(structuredClone(selected), selected);

    const free = runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, {
        decisionId: "free-text",
        question: "What should happen next?",
        options: [],
        statePath: join(stateDirectory, "free.json"),
      }),
    );
    await waitForPrompt(stderrText, 2);
    stdin.write("Pause and ask the owner.\n");
    const typed = await free;
    assert.equal(typed.status, "answered");
    assert.equal(typed.answer, "Pause and ask the owner.");
  });
});

test("reasks after empty or invalid input and never accepts a silent default", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
    stdin,
    stderrText,
  }) => {
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const running = runWorkflow(artifact.entryPath, askInput(stateDirectory));
    await waitForPrompt(stderrText);
    stdin.write("\n");
    stdin.write("9\n");
    stdin.write("workspace-write\n");
    const result = await running;
    assert.equal(result.status, "answered");
    assert.equal(result.answer, "workspace-write");
    assert.equal(stderrText().includes("Invalid answer."), true);
    const record = await readRecord(join(stateDirectory, "decision.json"));
    assert.equal(record.status, "answered");
    assert.equal(record.answer, "workspace-write");
    assert.equal(record.question, "Which sandbox should the adapter use?");
  });
});

test("saves pending in a noninteractive environment", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
    step,
    stdin,
    stderrText,
  }) => {
    step.setAskHumanIoForTest({
      stdin,
      stderr: new PassThrough(),
      interactive: false,
    });
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const result = await runWorkflow(artifact.entryPath, askInput(stateDirectory));
    assert.equal(result.status, "pending");
    assert.equal(result.reason, "noninteractive");
    assert.equal(stderrText().includes("Answer:"), false);
    const record = await readRecord(join(stateDirectory, "decision.json"));
    assert.equal(record.status, "pending");
    assert.equal(record.answer, null);
  });
});

test("saves pending on EOF and cancels a waiting question", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
    stdin,
    stderrText,
    step,
  }) => {
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const eofRun = runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: join(stateDirectory, "eof.json") }),
    );
    await waitForPrompt(stderrText);
    stdin.end();
    const eof = await eofRun;
    assert.equal(eof.status, "pending");
    assert.equal(eof.reason, "eof");
    assert.equal((await readRecord(join(stateDirectory, "eof.json"))).status, "pending");

    const nextStdin = new PassThrough();
    const nextStderr = new PassThrough();
    const chunks = [];
    nextStderr.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    step.setAskHumanIoForTest({
      stdin: nextStdin,
      stderr: nextStderr,
      interactive: true,
    });

    const controller = new AbortController();
    const waiting = runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: join(stateDirectory, "cancel.json") }),
      { signal: controller.signal },
    );
    await waitForPrompt(() => Buffer.concat(chunks).toString("utf8"));
    controller.abort("stop-human");
    await assert.rejects(waiting, (error) => error instanceof CancellationError);
    assert.equal((await readRecord(join(stateDirectory, "cancel.json"))).status, "pending");
    assert.equal(step.isAskHumanBusyForTest(), false);

    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, askInput(stateDirectory), {
          signal: AbortSignal.abort("already"),
        }),
      (error) => error instanceof CancellationError,
    );
    nextStdin.end();
    nextStderr.end();
  });
});

test("rejects a second concurrent question and resumes saved decisions", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
    stdin,
    stderrText,
    step,
  }) => {
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const first = runWorkflow(artifact.entryPath, askInput(stateDirectory));
    await waitForPrompt(stderrText);

    const concurrent = await runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, {
        decisionId: "other-decision",
        statePath: join(stateDirectory, "other.json"),
      }),
    );
    assert.equal(concurrent.status, "blocked");
    assert.equal(concurrent.reason, "concurrent_question");

    stdin.write("2\n");
    const answered = await first;
    assert.equal(answered.status, "answered");
    assert.equal(answered.answer, "workspace-write");
    assert.equal(step.isAskHumanBusyForTest(), false);

    const replay = await runWorkflow(artifact.entryPath, askInput(stateDirectory));
    assert.equal(replay.status, "answered");
    assert.equal(replay.answer, "workspace-write");

    const pendingPath = join(stateDirectory, "resume.json");
    await writeFile(
      pendingPath,
      `${JSON.stringify({
        decisionId: "sandbox-choice",
        phase: "10.5.8",
        question: "Which sandbox should the adapter use?",
        options: ["read-only", "workspace-write"],
        recommendation: "read-only",
        evidence: "Planner and reviewer must not edit the tree.",
        independentWork: "CLI verification is complete.",
        status: "pending",
        answer: null,
        createdAt: "2026-12-28T00:00:00.000Z",
        updatedAt: "2026-12-28T00:00:00.000Z",
        answeredAt: null,
      })}\n`,
    );
    const resumed = runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: pendingPath }),
    );
    await waitForPrompt(stderrText, 2);
    stdin.write("1\n");
    const resumedAnswer = await resumed;
    assert.equal(resumedAnswer.status, "answered");
    assert.equal(resumedAnswer.answer, "read-only");
  });
});

test("blocks a mismatched decision and a persistence write failure", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
    stdin,
    stderrText,
  }) => {
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const first = runWorkflow(artifact.entryPath, askInput(stateDirectory));
    await waitForPrompt(stderrText);
    stdin.write("1\n");
    await first;

    const mismatch = await runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, {
        question: "A different question.",
      }),
    );
    assert.equal(mismatch.status, "blocked");
    assert.equal(mismatch.reason, "identity_mismatch");
    const record = await readRecord(join(stateDirectory, "decision.json"));
    assert.equal(record.question, "Which sandbox should the adapter use?");
    assert.equal(record.answer, "read-only");

    const blockedId = await runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { decisionId: "other-id" }),
    );
    assert.equal(blockedId.status, "blocked");
    assert.equal(blockedId.reason, "identity_mismatch");

    const persistPath = join(stateDirectory, "not-a-file");
    await mkdir(persistPath);
    const persist = await runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: persistPath }),
    );
    assert.equal(persist.status, "blocked");
    assert.equal(persist.reason, "persist_failed");
  });
});
