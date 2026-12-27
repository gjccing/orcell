import { mkdtemp, readFile, rm } from "node:fs/promises";
import { waitForReady } from "./readiness.mjs";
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
