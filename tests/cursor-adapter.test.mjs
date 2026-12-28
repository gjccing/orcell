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
    <step id="cursor" src=${JSON.stringify(adapterPath)}>
      <input name="prompt"><![CDATA[input.prompt]]></input>
      <input name="cwd"><![CDATA[input.cwd]]></input>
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

function assertSafeError(error, forbidden) {
  const text = `${error?.message ?? ""}\n${error?.stack ?? ""}`;
  for (const value of forbidden) {
    assert.equal(text.includes(value), false, text);
  }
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
    });

    assert.deepEqual(result, { text: prompt, exitCode: 0 });
    assert.deepEqual(structuredClone(result), result);

    const launch = await readLaunch(fixtureDirectory);
    assert.equal(launch.stdin, prompt);
    assert.equal(launch.cwd, await realpath(projectDirectory));
    assert.deepEqual(launch.argv, [
      "--print",
      "--output-format",
      "text",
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
      () => runWorkflow(artifact.entryPath, { prompt: "   ", cwd: projectDirectory }),
    );
    await assert.rejects(
      () => runWorkflow(artifact.entryPath, { prompt: "ok", cwd: "relative" }),
    );
    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, {
          prompt: "ok",
          cwd: join(projectDirectory, "missing"),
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

    await assert.rejects(
      () => runWorkflow(artifact.entryPath, { prompt, cwd: projectDirectory }),
      (error) => {
        assertSafeError(error, [prompt, "CURSOR_API_KEY"]);
        return true;
      },
    );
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

    await assert.rejects(
      () => runWorkflow(artifact.entryPath, { prompt, cwd: projectDirectory }),
      (error) => {
        assert.match(String(error?.message ?? error), /code 7/);
        assertSafeError(error, [prompt, "fixture-secret-stderr"]);
        return true;
      },
    );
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
    });
    assert.deepEqual(result, { text: "hello", exitCode: 0 });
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
    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, {
          prompt: "hello",
          cwd: projectDirectory,
        }),
      (error) => {
        assert.match(String(error?.message ?? error), /capture limit/);
        return true;
      },
    );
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
    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, {
          prompt: "hello",
          cwd: projectDirectory,
        }),
      (error) => {
        assert.match(String(error?.message ?? error), /capture limit/);
        assertSafeError(error, ["hello", "eeee"]);
        return true;
      },
    );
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
      await assert.rejects(
        () => runWorkflow(artifact.entryPath, { prompt, cwd: projectDirectory }),
        (error) => {
          assert.equal(error instanceof CancellationError, false);
          assertSafeError(error, [prompt, "secret-prompt-"]);
          return true;
        },
      );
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
    await assert.rejects(
      () =>
        runWorkflow(artifact.entryPath, {
          prompt: "hello",
          cwd: projectDirectory,
        }),
      (error) => {
        assert.match(String(error?.message ?? error), /terminated abnormally|failed to start|exited/);
        return true;
      },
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
      { prompt: "wait", cwd: projectDirectory },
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
          { prompt: "wait", cwd: projectDirectory },
          { signal: AbortSignal.abort("already") },
        ),
      (error) => error instanceof CancellationError,
    );
    assert.equal(await launchCount(fixtureDirectory), 0);
  });
});
