import { test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
    step.setAskHumanPersistForTest(null);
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
    assert.equal(
      (await readdir(stateDirectory)).some((name) => name.endsWith(".tmp")),
      false,
    );
  });
});

test("rejects a second simultaneously started question without writing state or reading stdin", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
    stdin,
    stderrText,
  }) => {
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const firstPath = join(stateDirectory, "first.json");
    const secondPath = join(stateDirectory, "second.json");
    const first = runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: firstPath }),
    );
    const second = runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, {
        decisionId: "second-decision",
        statePath: secondPath,
      }),
    );

    const early = await Promise.race([
      first.then((value) => ({ which: "first", value })),
      second.then((value) => ({ which: "second", value })),
    ]);
    assert.equal(early.value.status, "blocked");
    assert.equal(early.value.reason, "concurrent_question");

    const blockedPath = early.which === "first" ? firstPath : secondPath;
    const waitingPath = early.which === "first" ? secondPath : firstPath;
    await assert.rejects(() => access(blockedPath));
    await waitForPrompt(stderrText);
    stdin.write("1\n");
    const answered = early.which === "first" ? await second : await first;
    assert.equal(answered.status, "answered");
    assert.equal((await readRecord(waitingPath)).status, "answered");
    assert.equal(stdin.listenerCount("data"), 0);
  });
});

test("blocks corrupt or contradictory persisted records without overwriting them", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
  }) => {
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const cases = [
      {
        name: "missing-answer.json",
        body: {
          ...savedRecord(),
          status: "answered",
          answer: null,
          answeredAt: "2026-12-28T00:00:00.000Z",
        },
      },
      {
        name: "empty-answer.json",
        body: {
          ...savedRecord(),
          status: "answered",
          answer: "   ",
          answeredAt: "2026-12-28T00:00:00.000Z",
        },
      },
      {
        name: "pending-with-answer.json",
        body: {
          ...savedRecord(),
          status: "pending",
          answer: "read-only",
          answeredAt: null,
        },
      },
      {
        name: "bad-time.json",
        body: {
          ...savedRecord(),
          status: "answered",
          answer: "read-only",
          createdAt: "not-a-time",
          answeredAt: "2026-12-28T00:00:00.000Z",
        },
      },
    ];

    for (const entry of cases) {
      const statePath = join(stateDirectory, entry.name);
      const original = `${JSON.stringify(entry.body, null, 2)}\n`;
      await writeFile(statePath, original);
      const result = await runWorkflow(
        artifact.entryPath,
        askInput(stateDirectory, { statePath }),
      );
      assert.equal(result.status, "blocked");
      assert.equal(result.reason, "invalid_record");
      assert.equal(await readFile(statePath, "utf8"), original);
    }

    const brokenPath = join(stateDirectory, "broken.json");
    await writeFile(brokenPath, "{not-json");
    const broken = await runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: brokenPath }),
    );
    assert.equal(broken.status, "blocked");
    assert.equal(broken.reason, "invalid_record");
    assert.equal(await readFile(brokenPath, "utf8"), "{not-json");

    const nullPath = join(stateDirectory, "null.json");
    await writeFile(nullPath, "null\n");
    const nullRecord = await runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: nullPath }),
    );
    assert.equal(nullRecord.status, "blocked");
    assert.equal(nullRecord.reason, "invalid_record");
    assert.equal(await readFile(nullPath, "utf8"), "null\n");
  });
});

test("does not accept an answer after cancellation and handles stdin errors", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
    stdin,
    stderrText,
    step,
  }) => {
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const controller = new AbortController();
    const waiting = runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: join(stateDirectory, "late-cancel.json") }),
      { signal: controller.signal },
    );
    await waitForPrompt(stderrText);
    stdin.write("1\n");
    controller.abort("late-cancel");
    await assert.rejects(waiting, (error) => error instanceof CancellationError);
    assert.equal(
      (await readRecord(join(stateDirectory, "late-cancel.json"))).status,
      "pending",
    );
    assert.equal(step.isAskHumanBusyForTest(), false);

    const errorStdin = new PassThrough();
    const errorStderr = new PassThrough();
    const chunks = [];
    errorStderr.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    step.setAskHumanIoForTest({
      stdin: errorStdin,
      stderr: errorStderr,
      interactive: true,
    });

    let uncaught = null;
    const onUncaught = (error) => {
      uncaught = error;
    };
    process.on("uncaughtException", onUncaught);
    try {
      const failing = runWorkflow(
        artifact.entryPath,
        askInput(stateDirectory, { statePath: join(stateDirectory, "stdin-error.json") }),
      );
      await waitForPrompt(() => Buffer.concat(chunks).toString("utf8"));
      errorStdin.destroy(new Error("fixture stdin failure"));
      const failed = await failing;
      assert.equal(failed.status, "blocked");
      assert.equal(failed.reason, "stdin_error");
      assert.equal(
        (await readRecord(join(stateDirectory, "stdin-error.json"))).status,
        "pending",
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(uncaught, null);
      assert.equal(step.isAskHumanBusyForTest(), false);
    } finally {
      process.off("uncaughtException", onUncaught);
      errorStdin.end();
      errorStderr.end();
    }
  });
});

test("cleans a failed temporary write and keeps the previous decision record", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    stateDirectory,
    stdin,
    stderrText,
    step,
  }) => {
    step.setAskHumanIoForTest({
      stdin,
      stderr: new PassThrough(),
      interactive: false,
    });
    const artifact = await buildAskWorkflow(sourceDirectory, outputDirectory);
    const pendingPath = join(stateDirectory, "rewrite.json");
    const pendingBody = `${JSON.stringify(savedRecord(), null, 2)}\n`;
    await writeFile(pendingPath, pendingBody);

    step.setAskHumanPersistForTest({
      writeFile: async () => {
        throw new Error("fixture write failure");
      },
      rename: async () => {
        throw new Error("rename must not run after a write failure");
      },
    });
    const writeFailed = await runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: pendingPath }),
    );
    assert.equal(writeFailed.status, "blocked");
    assert.equal(writeFailed.reason, "persist_failed");
    assert.equal(await readFile(pendingPath, "utf8"), pendingBody);
    assert.equal(
      (await readdir(stateDirectory)).some((name) => name.endsWith(".tmp")),
      false,
    );
    assert.equal(stderrText().includes("Answer:"), false);

    step.setAskHumanPersistForTest({
      writeFile: (handle, contents) => handle.writeFile(contents, "utf8"),
      rename: async () => {
        throw new Error("fixture rename failure");
      },
    });
    const renameFailed = await runWorkflow(
      artifact.entryPath,
      askInput(stateDirectory, { statePath: pendingPath }),
    );
    assert.equal(renameFailed.status, "blocked");
    assert.equal(renameFailed.reason, "persist_failed");
    assert.equal(await readFile(pendingPath, "utf8"), pendingBody);
    assert.equal(
      (await readdir(stateDirectory)).some((name) => name.endsWith(".tmp")),
      false,
    );
    assert.equal(stderrText().includes("Answer:"), false);
    assert.equal(step.isAskHumanBusyForTest(), false);
  });
});

function savedRecord() {
  return {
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
  };
}
