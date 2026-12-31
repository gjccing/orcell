import { Console } from "node:console";
import { syncBuiltinESMExports } from "node:module";
import { startEntry, type EntryFunction } from "../workflow-run.js";
import type { InputValues } from "../kernel/input-output.js";
import { assertJsonValue } from "../kernel/json-value.js";
import { replayRunEvents } from "../events.js";

export class UsageError extends Error {}

export function parseInputs({ json, args, names }: {
  json?: string; args: string[]; names: string[];
}): InputValues {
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

export async function execute({ entryPath, input, includeValues }: {
  entryPath: string; input: InputValues; includeValues?: boolean;
}, run?: EntryFunction): Promise<string | undefined> {
  // This is a standalone process. Keep console diagnostics (including named
  // node:console imports) on stderr for the entire lifetime of user code.
  Object.assign(console, new Console(process.stderr));
  syncBuiltinESMExports();
  const handle = startEntry(entryPath, input, {
    captureConsole: true,
    includeValues,
  }, run);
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
    return encodeResult(result);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

export function replay({ file, runId }: { file: string; runId?: string }) {
  return replayRunEvents(file, { runId });
}
