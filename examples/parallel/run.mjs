import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkflow, runWorkflow } from "orcell";

const directory = dirname(fileURLToPath(import.meta.url));
const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-parallel-"));

try {
  const artifact = await buildWorkflow(
    join(directory, "workflow.xml"),
    outputDirectory,
  );
  const output = await runWorkflow(artifact.entryPath, { left: 2, right: 3 });
  console.log(output);
} finally {
  await rm(outputDirectory, { recursive: true, force: true });
}
