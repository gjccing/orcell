import { Console } from "node:console";
import { syncBuiltinESMExports } from "node:module";
import type { Blob } from "node:buffer";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runInternal } from "./kernel/bootstrap.js";
import { decodeReplay } from "./observability/steps.js";
import { WorkflowStructureError, XmlParseError } from "./index.js";
import type { EntryFunction } from "./workflow-run.js";
import { execute, parseInputs, UsageError } from "./cli/steps.js";

const usage = `Usage: orcell validate <workflow.xml> [--resources]
       orcell build <workflow.xml>
       orcell exec <workflow.xml> [--include-values] [--input <json-object> | args...]
       orcell status <log-file> [--run-id <id>]`;

function print(value: unknown): void {
  if (value === undefined) return;
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  process.stdout.write(text + "\n");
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
  const options = { json: values.input?.[0], args: positionals };
  const includeValues = values["include-values"];
  // Direct artifacts already own a live ESM entry (possibly still evaluating).
  const result = entry
    ? await execute({ entryPath: path, input: parseInputs({ ...options, names: entry.names }), includeValues }, entry.run)
    : await runInternal<string | undefined>(new URL("./cli/exec.gen.mjs", import.meta.url), {
        sourcePath: path, ...options, includeValues,
      });
  if (result === undefined) return;
  process.stdout.once("error", error => {
    console.error("ORCELL_OUTPUT_ERROR", error.message);
    process.exitCode = 1;
  });
  try {
    process.stdout.write(result + "\n");
  } catch (error) {
    console.error("ORCELL_OUTPUT_ERROR", error);
    process.exitCode = 1;
  }
}

async function main([command, file, ...args]: string[]) {
  if (command === "--help" || command === "-h") return print(usage);
  if (!file) throw new UsageError();
  switch (command) {
    case "validate":
      if (args.length && (args.length !== 1 || args[0] !== "--resources")) throw new UsageError();
      return print(await runInternal(new URL("./cli/validate.gen.mjs", import.meta.url), {
        sourcePath: resolve(file), resources: args.length === 1,
      }));
    case "build":
      if (args.length) throw new UsageError();
      return print(await runInternal(new URL("./cli/build.gen.mjs", import.meta.url), { sourcePath: file }));
    case "exec":
      return exec(file, args);
    case "status": {
      const { values } = parseArgs({ args, options: { "run-id": { type: "string" } } });
      const data = await runInternal<Blob>(new URL("./cli/status.gen.mjs", import.meta.url), {
        file, runId: values["run-id"],
      });
      return print(await decodeReplay(data));
    }
    default:
      throw new UsageError(`Unknown command: ${command}`);
  }
}

export async function runCli(entry?: DirectEntry): Promise<void> {
  const args = process.argv.slice(2);
  // Keep standard console diagnostics from both extensions and steps off stdout.
  Object.assign(console, new Console(process.stderr));
  syncBuiltinESMExports();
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
          console.error(`${location?.sourcePath ?? error.sourcePath}${at}: ${message}`);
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
