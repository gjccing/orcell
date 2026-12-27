import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { watch } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkflow, runWorkflow } from "orcell";

const directory = dirname(fileURLToPath(import.meta.url));
const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-http-out-"));
const readyDirectory = await mkdtemp(join(tmpdir(), "orcell-http-ready-"));
const readyPath = join(readyDirectory, "ready.json");
const controller = new AbortController();
let running;

try {
  const artifact = await buildWorkflow(
    join(directory, "workflow.xml"),
    outputDirectory,
  );
  running = runWorkflow(
    artifact.entryPath,
    { readyPath, failOnPath: "" },
    { signal: controller.signal },
  );

  await waitForReady(readyPath, running);
  const ready = JSON.parse(await readFile(readyPath, "utf8"));
  const response = await fetch(`http://127.0.0.1:${ready.port}/hello`, {
    method: "POST",
    body: "orcell",
  });
  console.log(await response.json());
} finally {
  controller.abort("example cleanup");
  try {
    if (running !== undefined) {
      await running.catch((error) => {
        if (error?.name !== "CancellationError") {
          throw error;
        }
      });
    }
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
    await rm(readyDirectory, { recursive: true, force: true });
  }
}

async function waitForReady(path, workflow) {
  const fileWait = createFileWait(path);
  try {
    await Promise.race([
      fileWait.promise,
      workflow.then(
        () => {
          throw new Error("Workflow ended before readiness");
        },
        (error) => {
          throw error;
        },
      ),
    ]);
  } finally {
    fileWait.close();
  }
}

function createFileWait(path) {
  let watcher;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    watcher?.close();
  };

  const promise = (async () => {
    if (await fileExists(path)) {
      return;
    }
    if (closed) {
      return;
    }

    await new Promise((resolve, reject) => {
      const check = async () => {
        try {
          if (await fileExists(path)) {
            close();
            resolve();
          }
        } catch (error) {
          close();
          reject(error);
        }
      };

      watcher = watch(dirname(path), () => {
        void check();
      });
      watcher.once("error", (error) => {
        close();
        reject(error);
      });
      void check();
    });
  })();

  return { promise, close };
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
