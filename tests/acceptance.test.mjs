import { once } from "node:events";
import { connect } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createFileWait, waitForReady } from "../examples/http-server/readiness.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CancellationError, buildWorkflow, runWorkflow } from "orcell";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const sequentialXml = join(repositoryRoot, "examples/sequential/workflow.xml");
const parallelXml = join(repositoryRoot, "examples/parallel/workflow.xml");
const httpXml = join(repositoryRoot, "examples/http-server/workflow.xml");

async function withOutputDirectory(run) {
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-accept-out-"));
  const readyDirectory = await mkdtemp(join(tmpdir(), "orcell-accept-ready-"));
  const sessions = [];
  try {
    await run({ outputDirectory, readyDirectory, sessions });
  } finally {
    for (const session of sessions) {
      if (!session.isSettled()) {
        await stopHttpWorkflow(session);
      }
    }
    await rm(outputDirectory, { recursive: true, force: true });
    await rm(readyDirectory, { recursive: true, force: true });
  }
}

function countOpenFileWatchers() {
  return process
    .getActiveResourcesInfo()
    .filter((name) => name === "FSEventWrap").length;
}

test("does not leave a watcher when cancelled before watcher creation", async () => {
  const readyDirectory = await mkdtemp(join(tmpdir(), "orcell-accept-ready-"));
  try {
    const readyPath = join(readyDirectory, "ready.json");
    const before = countOpenFileWatchers();
    const fileWait = createFileWait(readyPath);
    fileWait.close();
    let timeoutId;
    try {
      await Promise.race([
        fileWait.promise,
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => {
            reject(new Error("file wait did not finish after cancel"));
          }, 1000);
        }),
      ]);
    } finally {
      clearTimeout(timeoutId);
    }

    const deadline = Date.now() + 1000;
    let after = countOpenFileWatchers();
    while (after !== before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      after = countOpenFileWatchers();
    }
    assert.equal(after, before);
  } finally {
    await rm(readyDirectory, { recursive: true, force: true });
  }
});

function runNodeEval(source) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", source],
      {
        cwd: repositoryRoot,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr, child });
        return;
      }
      reject(new Error(`Process exited with ${code}: ${stderr || stdout}`));
    });
  });
}

async function startHttpWorkflow(
  outputDirectory,
  readyDirectory,
  options = {},
  sessions = [],
) {
  const readyPath = join(readyDirectory, "ready.json");
  const artifact = await buildWorkflow(httpXml, outputDirectory);
  const controller = new AbortController();
  let settled = false;
  const running = runWorkflow(
    artifact.entryPath,
    {
      readyPath,
      failOnPath: options.failOnPath ?? "",
    },
    { ...options.observation, signal: controller.signal },
  ).finally(() => {
    settled = true;
  });

  try {
    await waitForReady(readyPath, running);
    const ready = JSON.parse(await readFile(readyPath, "utf8"));
    const session = {
      artifact,
      controller,
      ready,
      running,
      isSettled() {
        return settled;
      },
    };
    sessions.push(session);
    return session;
  } catch (error) {
    controller.abort("acceptance readiness failed");
    await running.catch(() => {});
    throw error;
  }
}

async function stopHttpWorkflow(session) {
  session.controller.abort("acceptance complete");
  await session.running.catch((error) => {
    if (!(error instanceof CancellationError)) {
      throw error;
    }
  });
}

test("runs the sequential example with the expected output", async () => {
  await withOutputDirectory(async ({ outputDirectory }) => {
    const artifact = await buildWorkflow(sequentialXml, outputDirectory);
    assert.equal(await runWorkflow(artifact.entryPath), 25);
    assert.equal(await runWorkflow(artifact.entryPath, { number: 4 }), 13);
  });
});

test("runs the sequential example external step and XML-relative import", async () => {
  await withOutputDirectory(async ({ outputDirectory }) => {
    const artifact = await buildWorkflow(sequentialXml, outputDirectory);
    const output = await runWorkflow(artifact.entryPath, { number: 7 });
    assert.equal(output, 19);
  });
});

test("runs the parallel example with isolated concurrent scopes", async () => {
  await withOutputDirectory(async ({ outputDirectory }) => {
    const artifact = await buildWorkflow(parallelXml, outputDirectory);
    const output = await runWorkflow(artifact.entryPath, {
      left: 2,
      right: 3,
    });
    assert.equal(output.left, 20);
    assert.equal(output.right, 30);
  });
});

test("serves a real HTTP request from the HTTP example", async () => {
  await withOutputDirectory(async ({ outputDirectory, readyDirectory, sessions }) => {
    const session = await startHttpWorkflow(
      outputDirectory,
      readyDirectory,
      {},
      sessions,
    );
    try {
      const response = await fetch(
        `http://127.0.0.1:${session.ready.port}/hello`,
        { method: "POST", body: "one" },
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        method: "POST",
        url: "/hello",
        body: "one",
      });
    } finally {
      await stopHttpWorkflow(session);
    }
  });
});

test("keeps concurrent HTTP handler results isolated", async () => {
  await withOutputDirectory(async ({ outputDirectory, readyDirectory, sessions }) => {
    const session = await startHttpWorkflow(
      outputDirectory,
      readyDirectory,
      {},
      sessions,
    );
    try {
      const [first, second] = await Promise.all([
        fetch(`http://127.0.0.1:${session.ready.port}/first`, {
          method: "POST",
          body: "alpha",
        }),
        fetch(`http://127.0.0.1:${session.ready.port}/second`, {
          method: "POST",
          body: "beta",
        }),
      ]);
      assert.deepEqual(await first.json(), {
        method: "POST",
        url: "/first",
        body: "alpha",
      });
      assert.deepEqual(await second.json(), {
        method: "POST",
        url: "/second",
        body: "beta",
      });
    } finally {
      await stopHttpWorkflow(session);
    }
  });
});

test("keeps the HTTP workflow alive after the setup step finishes", async () => {
  await withOutputDirectory(async ({ outputDirectory, readyDirectory, sessions }) => {
    const session = await startHttpWorkflow(
      outputDirectory,
      readyDirectory,
      {},
      sessions,
    );
    try {
      assert.equal(session.isSettled(), false);
      const response = await fetch(
        `http://127.0.0.1:${session.ready.port}/alive`,
      );
      assert.equal(response.status, 200);
      assert.equal(session.isSettled(), false);
    } finally {
      await stopHttpWorkflow(session);
    }
  });
});

test("stops the HTTP server through external cancellation", async () => {
  await withOutputDirectory(async ({ outputDirectory, readyDirectory, sessions }) => {
    const session = await startHttpWorkflow(
      outputDirectory,
      readyDirectory,
      {},
      sessions,
    );
    session.controller.abort("stop server");
    await assert.rejects(session.running, (error) => {
      return error instanceof CancellationError;
    });
    await assert.rejects(() =>
      fetch(`http://127.0.0.1:${session.ready.port}/stopped`),
    );
  });
});

test("shuts down the HTTP workflow when a handler fails", async () => {
  await withOutputDirectory(async ({ outputDirectory, readyDirectory, sessions }) => {
    const session = await startHttpWorkflow(
      outputDirectory,
      readyDirectory,
      { failOnPath: "/fail" },
      sessions,
    );
    try {
      const response = await fetch(
        `http://127.0.0.1:${session.ready.port}/fail`,
      );
      assert.equal(response.status, 500);
      await assert.rejects(session.running, /handler failed/);
      await assert.rejects(() =>
        fetch(`http://127.0.0.1:${session.ready.port}/after-failure`),
      );
    } finally {
      if (!session.isSettled()) {
        await stopHttpWorkflow(session);
      }
    }
  });
});

test("finishes HTTP cleanup before the workflow ends", async () => {
  await withOutputDirectory(async ({ outputDirectory, readyDirectory, sessions }) => {
    const session = await startHttpWorkflow(
      outputDirectory,
      readyDirectory,
      {},
      sessions,
    );
    session.controller.abort("cleanup");
    await assert.rejects(session.running, (error) => {
      return error instanceof CancellationError;
    });
    await assert.rejects(() =>
      fetch(`http://127.0.0.1:${session.ready.port}/closed`),
    );
  });
});

test("builds and runs the sequential example in different Node.js processes", async () => {
  await withOutputDirectory(async ({ outputDirectory }) => {
    const artifactPath = join(outputDirectory, "artifact.json");
    await runNodeEval(`
      import { writeFile } from "node:fs/promises";
      import { buildWorkflow } from "orcell";
      const artifact = await buildWorkflow(
        ${JSON.stringify(sequentialXml)},
        ${JSON.stringify(outputDirectory)},
      );
      await writeFile(${JSON.stringify(artifactPath)}, JSON.stringify(artifact));
    `);

    const artifact = JSON.parse(await readFile(artifactPath, "utf8"));
    const result = await runNodeEval(`
      import { runWorkflow } from "orcell";
      const output = await runWorkflow(
        ${JSON.stringify(artifact.entryPath)},
        { number: 4 },
      );
      process.stdout.write(String(output));
    `);
    assert.equal(result.stdout, "13");
  });
});

test("runs a built artifact without recompiling the original XML", async () => {
  await withOutputDirectory(async ({ outputDirectory }) => {
    const sourceDirectory = await mkdtemp(
      join(tmpdir(), "orcell-accept-src-"),
    );
    try {
      await mkdir(join(sourceDirectory, "examples"), { recursive: true });
      const copiedXml = join(sourceDirectory, "workflow.xml");
      await writeFile(
        copiedXml,
        await readFile(sequentialXml, "utf8"),
      );
      await writeFile(
        join(sourceDirectory, "double.mjs"),
        await readFile(
          join(repositoryRoot, "examples/sequential/double.mjs"),
          "utf8",
        ),
      );
      await writeFile(
        join(sourceDirectory, "add.mjs"),
        await readFile(
          join(repositoryRoot, "examples/sequential/add.mjs"),
          "utf8",
        ),
      );

      await writeFile(join(sourceDirectory, "adjust.mjs"), await readFile(join(repositoryRoot, "examples/sequential/adjust.mjs"), "utf8"));
      const artifact = await buildWorkflow(copiedXml, outputDirectory);
      await rm(copiedXml);
      assert.equal(await runWorkflow(artifact.entryPath, { number: 4 }), 13);
    } finally {
      await rm(sourceDirectory, { recursive: true, force: true });
    }
  });
});

test("executes a generated artifact through native ESM import", async () => {
  await withOutputDirectory(async ({ outputDirectory }) => {
    const artifact = await buildWorkflow(sequentialXml, outputDirectory);
    const loaded = await import(artifact.entryUrl);
    assert.equal(typeof loaded.default, "function");
    assert.equal(await loaded.default({ number: 4 }), 13);
  });
});

test("HTTP cancellation closes an unfinished upload without waiting for the client", async () => {
  await withOutputDirectory(async ({ outputDirectory, readyDirectory, sessions }) => {
    const session = await startHttpWorkflow(outputDirectory, readyDirectory, {}, sessions);
    const client = connect(session.ready.port, "127.0.0.1");
    let timeout;
    try {
      const continued = once(client, "data");
      client.write([
        "POST /upload HTTP/1.1", "Host: localhost", "Content-Length: 100",
        "Expect: 100-continue", "", "partial",
      ].join("\r\n"));
      assert.match(String((await continued)[0]), /100 Continue/);
      await Promise.race([
        stopHttpWorkflow(session),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("shutdown stalled")), 2000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      client.destroy();
    }
  });
});

test("readiness propagates filesystem errors other than a missing file", async () => {
  await withOutputDirectory(async ({ readyDirectory }) => {
    const file = join(readyDirectory, "file");
    await writeFile(file, "");
    const waiting = createFileWait(join(file, "ready.json"));
    try {
      await assert.rejects(waiting.promise, { code: "ENOTDIR" });
    } finally {
      waiting.close();
    }
  });
});

test("concurrent HTTP requests run as distinct child workflows in one trace", async () => {
  await withOutputDirectory(async ({ outputDirectory, readyDirectory, sessions }) => {
    const events = [];
    const observation = { includeValues: true, onEvent: event => events.push(event) };
    const session = await startHttpWorkflow(outputDirectory, readyDirectory, { observation }, sessions);
    const origin = `http://127.0.0.1:${session.ready.port}`;
    const paths = Array.from({ length: 12 }, (_, i) => "/request-" + i);
    const responses = await Promise.all(paths.map(async path => {
      const response = await fetch(origin + path, { headers: { "x-request": path } });
      assert.equal(response.status, 200);
      return response.json();
    }));
    assert.deepEqual(responses.map(r => r.url), paths);
    await stopHttpWorkflow(session);
    const children = events.filter(e => e.type === "container.input");
    assert.equal(new Set(children.map(e => e.instanceId)).size, paths.length);
    assert.deepEqual(children.map(e => e.input.request.headers["x-request"]).sort(), [...paths].sort());
    assert.equal(new Set(events.map(e => e.runId)).size, 1);
    assert.equal(events.at(-1).type, "workflow.cancelled");
  });
});

test("shutdown closes a connected client that has not finished its request headers", { timeout: 5000 }, async () => {
  await withOutputDirectory(async ({ outputDirectory, readyDirectory, sessions }) => {
    const session = await startHttpWorkflow(outputDirectory, readyDirectory, {}, sessions);
    const socket = connect(session.ready.port, "127.0.0.1");
    try {
      await once(socket, "connect");
      socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nX-Incomplete:");
      let socketError;
      socket.on("error", error => { socketError = error; });
      const closed = new Promise(resolve => socket.once("close", resolve));
      await stopHttpWorkflow(session);
      await closed;
      if (socketError) assert.equal(socketError.code, "ECONNRESET");
    } finally {
      socket.destroy();
    }
  });
});
