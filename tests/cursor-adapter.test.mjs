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

const adapterPath = join(process.cwd(), "development/steps/cursor.mjs");
const adapterUrl = pathToFileURL(adapterPath).href;
const fixturePath = join(process.cwd(), "tests/fixtures/cursor-agent.mjs");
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
    join(process.cwd(), ".workflow", "orcell-cursor-src-"),
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-cursor-out-"));
  const projectDirectory = await mkdtemp(join(tmpdir(), "orcell-cursor-proj-"));
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "orcell-cursor-fix-"));
  const previous = {
    dir: process.env.ORCELL_CURSOR_FIXTURE_DIR,
    mode: process.env.ORCELL_CURSOR_FIXTURE_MODE,
    output: process.env.ORCELL_CURSOR_FIXTURE_OUTPUT,
  };
  process.env.ORCELL_CURSOR_FIXTURE_DIR = fixtureDirectory;
  process.env.ORCELL_CURSOR_FIXTURE_MODE = "success";

  const adapter = await import(adapterUrl);
  adapter.setCursorAdapterExecutableForTest(fixturePath);

  try {
    await run({
      sourceDirectory,
      outputDirectory,
      projectDirectory,
      fixtureDirectory,
      adapter,
    });
  } finally {
    adapter.setCursorAdapterExecutableForTest(null);
    restoreEnv("ORCELL_CURSOR_FIXTURE_DIR", previous.dir);
    restoreEnv("ORCELL_CURSOR_FIXTURE_MODE", previous.mode);
    restoreEnv("ORCELL_CURSOR_FIXTURE_OUTPUT", previous.output);
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
    await rm(projectDirectory, { recursive: true, force: true });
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

function cursorWorkflowXml() {
  return `<workflow>
    <input name="prompt"/>
    <input name="cwd"/>
    <input name="schema"/>
    <input name="model"/>
    <input name="sessionId"/>
    <step id="cursor" src=${JSON.stringify(adapterPath)}>
      <input name="prompt"><![CDATA[input.prompt]]></input>
      <input name="cwd"><![CDATA[input.cwd]]></input>
      <input name="schema"><![CDATA[input.schema]]></input>
      <input name="model"><![CDATA[input.model]]></input>
      <input name="sessionId"><![CDATA[input.sessionId]]></input>
    </step>
    <output><![CDATA[nodes.cursor]]></output>
  </workflow>`;
}

async function buildCursorWorkflow(sourceDirectory, outputDirectory) {
  const sourcePath = await writeXml(
    sourceDirectory,
    "cursor.xml",
    cursorWorkflowXml(),
  );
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

function successResult(text) {
  return {
    ok: true,
    text,
    output: text,
    sessionId: "11111111-1111-4111-8111-111111111111",
  };
}

test("runs the cursor adapter through Orcell and returns cloneable text", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const prompt = "plain prompt";
    const result = await runWorkflow(artifact.entryPath, {
      prompt,
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: undefined,
    });

    assert.deepEqual(result, successResult(prompt));
    assert.deepEqual(structuredClone(result), result);

    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.stdin, prompt);
    assert.equal(launch.cwd, await realpath(projectDirectory));
    assert.deepEqual(launch.argv, [
      "--print",
      "--output-format",
      "json",
      "--workspace",
      projectDirectory,
    ]);
    assert.equal(launch.argv.includes("--trust"), false);
    assert.equal(launch.argv.includes("--force"), false);
    assert.equal(launch.argv.includes("--yolo"), false);
    assert.equal(await launchCount(fixtureDirectory), 1);
  });
});

test("preserves prompt quotes, Unicode, newlines and shell metacharacters", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const prompt = "Say \"你好\"\n$(whoami); `id` && echo 'x'|cat";
    const result = await runWorkflow(artifact.entryPath, {
      prompt,
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: undefined,
    });

    assert.equal(result.text, prompt);
    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.stdin, prompt);
    assert.equal(launch.argv.includes(prompt), false);
  });
});

test("rejects invalid input before spawn", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);

    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, {
          prompt: "   ",
          cwd: projectDirectory,
          schema: undefined,
          model: undefined,
          sessionId: undefined,
        }),
    );
    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, {
          prompt: "ok",
          cwd: "relative",
          schema: undefined,
          model: undefined,
          sessionId: undefined,
        }),
    );
    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, {
          prompt: "ok",
          cwd: join(projectDirectory, "missing"),
          schema: undefined,
          model: undefined,
          sessionId: undefined,
        }),
    );
    assert.equal(await launchCount(fixtureDirectory), 0);
  });
});

test("reports a missing executable without echoing the prompt", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
    adapter,
  }) => {
    adapter.setCursorAdapterExecutableForTest(
      join(fixtureDirectory, "missing-cursor-agent"),
    );
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const prompt = "secret-prompt-value";
    const result = await runWorkflow(artifact.entryPath, {
      prompt,
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure.detail, "spawn_failed");
    assert.equal(JSON.stringify(result).includes(prompt), false);
    assert.equal(await launchCount(fixtureDirectory), 0);
  });
});

test("fails on nonzero exit without echoing stderr or the prompt", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
  }) => {
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "fail";
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const prompt = "secret-prompt-value";
    const result = await runWorkflow(artifact.entryPath, {
      prompt,
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure.detail, "nonzero_exit");
    assert.equal(JSON.stringify(result).includes(prompt), false);
    assert.equal(JSON.stringify(result).includes("fixture-secret-stderr"), false);
    assert.equal(await launchCount(fixtureDirectory), 1);
  });
});

test("drains stderr on success without putting it in the result", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
  }) => {
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "stderr-ok";
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const result = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: undefined,
    });
    assert.deepEqual(result, successResult("hello"));
  });
});

test("fails explicitly when captured stdout exceeds the bound", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
  }) => {
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "overflow-stdout";
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const result = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure.detail, "output_limit");
  });
});

test("fails explicitly when captured stderr exceeds the bound", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
  }) => {
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "overflow-stderr";
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const result = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failure.detail, "output_limit");
    assert.equal(JSON.stringify(result).includes("eeee"), false);
  });
});

test("fails when the child closes stdin before a large prompt is written", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
  }) => {
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "close-stdin";
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const prompt = `secret-prompt-${"x".repeat(512 * 1024)}`;
    let uncaught = null;
    const onUncaught = (error) => {
      uncaught = error;
    };
    process.on("uncaughtException", onUncaught);

    try {
      const result = await runWorkflow(artifact.entryPath, {
        prompt,
        cwd: projectDirectory,
        schema: undefined,
        model: undefined,
        sessionId: undefined,
      });
      assert.equal(result.ok, false);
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

test("collectBounded resolves after a normal stream end", async () => {
  const stream = new PassThrough();
  const collected = collectBounded(stream, 1024);
  stream.end("complete output");
  await collected.done;
  assert.equal(collected.text, "complete output");
  assert.equal(collected.overflow, false);
});

test("collectBounded rejects a close before normal read completion", async () => {
  const stream = new PassThrough();
  const collected = collectBounded(stream, 1024);
  stream.write("partial output");
  stream.destroy();
  await assert.rejects(() => collected.done);
  assert.equal(collected.text, "partial output");
});

test("collectBounded rejects a stream read error", async () => {
  const stream = new PassThrough();
  const collected = collectBounded(stream, 1024);
  stream.write("partial output");
  stream.destroy(new Error("fixture read failure"));
  await assert.rejects(() => collected.done);
  assert.equal(collected.text, "partial output");
});

test("fails on abnormal termination", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
  }) => {
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "crash";
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const result = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(result.ok, false);
    assert.equal(
      ["abnormal_termination", "spawn_failed", "nonzero_exit"].includes(
        result.failure.detail,
      ),
      true,
    );
  });
});

test("cancels a running fixture without leaving an orphan", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
  }) => {
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "hang";
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const controller = new AbortController();
    const running = runWorkflow(
      artifact.entryPath,
      {
        prompt: "wait",
        cwd: projectDirectory,
        schema: undefined,
        model: undefined,
        sessionId: undefined,
      },
      { signal: controller.signal },
    );

    await waitForStarted(fixtureDirectory);
    const pid = await readFixturePid(fixtureDirectory);
    controller.abort("stop-cursor");

    await assert.rejects(running, (error) => error instanceof CancellationError);
    assert.equal(await launchCount(fixtureDirectory), 1);
    await waitForProcessExit(pid);
  });
});

test("rejects a pre-aborted signal without launching the fixture", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    await assert.rejects(
      () =>
        runWorkflow(
          artifact.entryPath,
          {
            prompt: "wait",
            cwd: projectDirectory,
            schema: undefined,
            model: undefined,
            sessionId: undefined,
          },
          { signal: AbortSignal.abort("already") },
        ),
      (error) => error instanceof CancellationError,
    );
    assert.equal(await launchCount(fixtureDirectory), 0);
  });
});

test("validates an arbitrary caller schema and does not retry a mismatch", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    process.env.ORCELL_CURSOR_FIXTURE_MODE = "schema-success";
    process.env.ORCELL_CURSOR_FIXTURE_OUTPUT = '{"answer":"ok"}';
    const passed = await runWorkflow(artifact.entryPath, {
      prompt: "Return a short answer.",
      cwd: projectDirectory,
      schema: ARBITRARY_SCHEMA,
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(passed.ok, true);
    assert.deepEqual(passed.output, { answer: "ok" });
    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.stdin.includes("BEGIN OUTPUT SCHEMA"), true);
    assert.equal(launch.stdin.includes('"answer"'), true);

    process.env.ORCELL_CURSOR_FIXTURE_MODE = "schema-mismatch";
    const failed = await runWorkflow(artifact.entryPath, {
      prompt: "Return a short answer.",
      cwd: projectDirectory,
      schema: ARBITRARY_SCHEMA,
      model: undefined,
      sessionId: undefined,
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
    projectDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
    const illegal = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: { type: "object", unknownKeyword: true },
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(illegal.ok, false);
    assert.equal(
      ["invalid_schema", "unsupported_schema"].includes(illegal.failure.detail),
      true,
    );
    assert.equal(await launchCount(fixtureDirectory), 0);

    const resumed = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: undefined,
      model: "sonnet-4",
      sessionId: "11111111-1111-4111-8111-111111111111",
    });
    assert.equal(resumed.ok, true);
    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.argv.includes("--model"), true);
    assert.equal(launch.argv[launch.argv.indexOf("--model") + 1], "sonnet-4");
    assert.equal(launch.argv.includes("--resume"), true);
    assert.equal(
      launch.argv[launch.argv.indexOf("--resume") + 1],
      "11111111-1111-4111-8111-111111111111",
    );

    const unsupported = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: "not-a-uuid",
    });
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.failure.detail, "unsupported_resume");
    assert.equal(await launchCount(fixtureDirectory), 1);

    const flagLike = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: "--force",
    });
    assert.equal(flagLike.ok, false);
    assert.equal(flagLike.failure.detail, "unsupported_resume");
    assert.equal(await launchCount(fixtureDirectory), 1);

    process.env.ORCELL_CURSOR_FIXTURE_MODE = "invalid-session-id";
    const invalidReturned = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(invalidReturned.ok, false);
    assert.equal(invalidReturned.failure.detail, "invalid_structured_output");
    assert.equal(await launchCount(fixtureDirectory), 2);

    process.env.ORCELL_CURSOR_FIXTURE_MODE = "session-mismatch";
    const mismatch = await runWorkflow(artifact.entryPath, {
      prompt: "hello",
      cwd: projectDirectory,
      schema: undefined,
      model: undefined,
      sessionId: "11111111-1111-4111-8111-111111111111",
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.failure.detail, "session_mismatch");
    assert.equal(await launchCount(fixtureDirectory), 3);
  });
});

test("isolates caller schemas across invocations", async () => {
  await withWorkspace(async ({
    sourceDirectory,
    outputDirectory,
    projectDirectory,
    fixtureDirectory,
  }) => {
    const artifact = await buildCursorWorkflow(sourceDirectory, outputDirectory);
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

    process.env.ORCELL_CURSOR_FIXTURE_MODE = "schema-success";
    process.env.ORCELL_CURSOR_FIXTURE_OUTPUT = '{"answer":"ok"}';
    const first = await runWorkflow(artifact.entryPath, {
      prompt: "Return a short answer.",
      cwd: projectDirectory,
      schema: firstSchema,
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(first.ok, true);
    assert.deepEqual(first.output, { answer: "ok" });

    process.env.ORCELL_CURSOR_FIXTURE_OUTPUT = '{"count":1}';
    const second = await runWorkflow(artifact.entryPath, {
      prompt: "Return a count.",
      cwd: projectDirectory,
      schema: secondSchema,
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(second.ok, true);
    assert.deepEqual(second.output, { count: 1 });

    const leftover = await runWorkflow(artifact.entryPath, {
      prompt: "Return a short answer.",
      cwd: projectDirectory,
      schema: { $ref: "https://example.test/out" },
      model: undefined,
      sessionId: undefined,
    });
    assert.equal(leftover.ok, false);
    assert.equal(
      ["invalid_schema", "unsupported_schema"].includes(leftover.failure.detail),
      true,
    );
    assert.equal(await launchCount(fixtureDirectory), 2);

    for (let index = 0; index < 5; index += 1) {
      process.env.ORCELL_CURSOR_FIXTURE_OUTPUT = '{"answer":"ok"}';
      const repeated = await runWorkflow(artifact.entryPath, {
        prompt: "Return a short answer.",
        cwd: projectDirectory,
        schema: firstSchema,
        model: undefined,
        sessionId: undefined,
      });
      assert.equal(repeated.ok, true);
    }
  });
});
