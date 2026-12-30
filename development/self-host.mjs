import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { buildWorkflow, startWorkflow, CancellationError } from "orcell";
import { bindDevelopmentLog, createRedactedLogSink, writeDevelopmentLog } from "./lib/run-log.mjs";

const xml = fileURLToPath(new URL("./workflow.xml", import.meta.url));
const planPath = fileURLToPath(new URL("./plans/self-hosting.md", import.meta.url));
const runId = process.argv[2] ?? "";
let stage = "build";
try {
  if (process.argv.length > 3) throw new Error("Expected at most one run ID");
  const artifact = await buildWorkflow(xml, resolve(".workflow"));
  stage = "run";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logPath = resolve(".workflow", `${stamp}-${randomUUID()}.jsonl`);
  const log = createRedactedLogSink(logPath);
  bindDevelopmentLog(logPath);
  const handle = startWorkflow(artifact.entryPath, { planPath, runId }, {
    captureConsole: true,
    includeValues: true,
    logPath: false,
    eventSink: log,
    onLogError(error) { console.error("Log write failed:", error.code ?? error.name); },
  });
  console.error("Log:", logPath);
  const cancel = signal => handle.abort(signal);
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const result = await handle.result;
    writeDevelopmentLog({ type: "development.result", output: result ?? null });
    // A blocked controller is a valid workflow return value, but not a successful run.
    if (result?.ok !== true) process.exitCode = 1;
    console.error(result?.ok === true ? "Completed" : "Stopped", "— log:", logPath);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
} catch (error) {
  writeDevelopmentLog({
    type: "development.result",
    output: { ok: false, reason: error?.name ?? "Error" },
  });
  console.error("Self-hosting " + stage + " failed:", error?.name, error?.code ?? "",
    stage === "build" ? error?.message : "See the stage diagnostics and run log.");
  process.exitCode = error instanceof CancellationError ? 130 : 1;
}
