import { Console } from "node:console";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startEntry, type EntryFunction } from "./workflow-run.js";
import { parseArgs } from "node:util";
import { assertJsonValue } from "./kernel/json-value.js";
import { replayRunEvents } from "./events.js";
import {
  buildWorkflow,
  validateWorkflow,
  WorkflowStructureError,
  XmlParseError,
  type InputValues,
} from "./index.js";
import { buildWorkflowArtifact } from "./workflow-artifact.js";
import { loadWorkflow } from "./workflow-source.js";

const usage = `Usage: orcell validate <workflow.xml> [--resources]
       orcell build <workflow.xml>
       orcell exec <workflow.xml> [--include-values] [--input <json-object> | args...]
       orcell status <log-file> [--run-id <id>]`;

class UsageError extends Error {}

function print(value: unknown): void {
  if (value === undefined) return;
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  process.stdout.write(text + "\n");
}

function parseInputs(json: string | undefined, args: string[], names: string[]): InputValues {
  if (json === undefined) {
    if (args.length > names.length) throw new UsageError("Too many positional inputs");
    return Object.fromEntries(args.map((value, i) => [names[i], value]));
  }
  if (args.length) throw new UsageError("Cannot combine --input and positional inputs");
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new UsageError("--input expects valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new UsageError("--input expects a JSON object");
  }
  return value as InputValues;
}

function encodeResult(value: unknown): string {
  try {
    assertJsonValue(value);
    if (value && typeof value === "object" && Object.hasOwn(value, "$orcell")) {
      return JSON.stringify({ $orcell: "value", value });
    }
    return JSON.stringify(value);
  } catch (error) {
    return JSON.stringify({ $orcell: "omitted", reason: error instanceof Error ? error.message : String(error) });
  }
}

type DirectEntry = { url: string; names: string[]; run: EntryFunction };

async function exec(path: string, args: string[], entry?: DirectEntry): Promise<void> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      input: { type: "string", multiple: true },
      "include-values": { type: "boolean" },
    },
  });
  if (values.input && values.input.length > 1) throw new UsageError("Repeated --input");
  const workflow = entry ?? await loadWorkflow(path);
  const names = "names" in workflow ? workflow.names : workflow.inputs.map(i => i.name);
  const input = parseInputs(values.input?.[0], positionals, names);
  const entryPath = "run" in workflow ? path : (await buildWorkflowArtifact(workflow, ".workflow")).entryPath;
  // This is a standalone process. Keep console diagnostics (including named
  // node:console imports) on stderr for the entire lifetime of user code.
  Object.assign(console, new Console(process.stderr));
  syncBuiltinESMExports();
  const handle = startEntry(entryPath, input, {
    captureConsole: true,
    includeValues: values["include-values"],
  }, entry?.run);
  const cancel = (signal: NodeJS.Signals) => handle.abort(signal);
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    console.error(`Log: ${handle.logPath}`);
    let result;
    try {
      result = await handle.result;
    } catch {
      const { terminal } = handle.getRunSnapshot();
      process.exitCode = terminal?.type === "workflow.cancelled" ? 130 : 1;
      console.error(terminal?.error ?? terminal?.reason ?? "Workflow failed");
      return;
    }
    process.stdout.once("error", error => {
      console.error("ORCELL_OUTPUT_ERROR", error.message);
      process.exitCode = 1;
    });
    try {
      process.stdout.write(encodeResult(result) + "\n");
    } catch (error) {
      console.error("ORCELL_OUTPUT_ERROR", error);
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

async function main([command, file, ...args]: string[]) {
  if (command === "--help" || command === "-h") return print(usage);
  if (!file) throw new UsageError();
  switch (command) {
    case "validate":
      if (args.length && (args.length !== 1 || args[0] !== "--resources")) throw new UsageError();
      await validateWorkflow(file, { resources: args.length === 1 });
      return print(`Valid workflow: ${resolve(file)}`);
    case "build":
      if (args.length) throw new UsageError();
      return print((await buildWorkflow(file, ".workflow")).entryPath);
    case "exec":
      return exec(file, args);
    case "status": {
      const { values } = parseArgs({ args, options: { "run-id": { type: "string" } } });
      return print(await replayRunEvents(file, { runId: values["run-id"] }));
    }
    default:
      throw new UsageError(`Unknown command: ${command}`);
  }
}

export async function runCli(entry?: DirectEntry): Promise<void> {
  const args = process.argv.slice(2);
  try {
    if (entry) await exec(fileURLToPath(entry.url), args, entry);
    else await main(args);
  } catch (error) {
    if (error instanceof UsageError ||
        (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS_"))) {
      if (error.message) console.error(error.message);
      console.error(usage);
      process.exitCode = 2;
    } else {
      if (error instanceof WorkflowStructureError) {
        for (const { message, location } of error.issues) {
          const at = location ? `:${location.line}:${location.column}` : "";
          console.error(`${error.sourcePath}${at}: ${message}`);
        }
      } else if (error instanceof XmlParseError && error.location) {
        console.error(`${process.argv[3]}:${error.location.line}:${error.location.column}: ${error.message}`);
      } else {
        console.error(error instanceof Error ? error.message : String(error));
      }
      process.exitCode = 1;
    }
  }
}
