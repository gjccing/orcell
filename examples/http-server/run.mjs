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

try {
  const artifact = await buildWorkflow(
    join(directory, "workflow.xml"),
    outputDirectory,
  );
  const running = runWorkflow(
    artifact.entryPath,
    { readyPath, failOnPath: "" },
    { signal: controller.signal },
  );

  await waitForFile(readyPath);
  const ready = JSON.parse(await readFile(readyPath, "utf8"));
  const response = await fetch(`http://127.0.0.1:${ready.port}/hello`, {
    method: "POST",
    body: "orcell",
  });
  console.log(await response.json());

  controller.abort("example complete");
  await running.catch((error) => {
    if (error?.name !== "CancellationError") {
      throw error;
    }
  });
} finally {
  controller.abort("example cleanup");
  await rm(outputDirectory, { recursive: true, force: true });
  await rm(readyDirectory, { recursive: true, force: true });
}

async function waitForFile(path) {
  try {
    await access(path);
    return;
  } catch {
    // Wait for the readiness file to appear.
  }

  await new Promise((resolve, reject) => {
    const watcher = watch(dirname(path), async () => {
      try {
        await access(path);
        watcher.close();
        resolve();
      } catch {
        // The directory changed before the readiness file existed.
      }
    });
    watcher.once("error", reject);
  });
}
