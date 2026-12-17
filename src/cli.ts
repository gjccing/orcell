#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { runWorkflow } from "./core/run.js";
import { validateWorkflow } from "./xml/workflow.js";

const COMMANDS_FILE = "orcell.commands.json";
const USAGE = `Usage: orcell validate <workflow.xml>
       orcell exec <workflow.xml> [arg...]
       orcell alias <name> <workflow.xml>
       orcell run <name> [arg...]`;

function failUsage(message?: string): void {
  if (message) console.error(message);
  console.error(USAGE);
  process.exitCode = 2;
}

/** A command name is one token. It cannot be a path. */
function validAliasName(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && !/[\s/\\]/.test(name);
}

function commandsPath(): string {
  return resolve(process.cwd(), COMMANDS_FILE);
}

/** Keep a workflow inside this directory relative to `orcell.commands.json`. */
function storedWorkflowPath(file: string): string {
  const absolute = resolve(file);
  const fromCwd = relative(process.cwd(), absolute);
  if (fromCwd === "" || fromCwd === ".." || fromCwd.startsWith(`..${sep}`) || isAbsolute(fromCwd)) return absolute;
  return fromCwd;
}

async function readCommands(): Promise<Record<string, string>> {
  let text: string;
  try {
    text = await readFile(commandsPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${COMMANDS_FILE} is not valid JSON`);
  }
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new Error(`${COMMANDS_FILE} must be a JSON object mapping names to workflow paths`);
  }
  const commands: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`${COMMANDS_FILE} alias '${name}' must be a workflow path`);
    }
    commands[name] = value;
  }
  return commands;
}

async function writeCommands(commands: Record<string, string>): Promise<void> {
  const sorted = Object.fromEntries(Object.entries(commands).sort(([a], [b]) => a.localeCompare(b)));
  await writeFile(commandsPath(), `${JSON.stringify(sorted, null, 2)}\n`);
}

function printResult(result: unknown): void {
  if (result !== undefined) {
    process.stdout.write(`${typeof result === "string" ? result : JSON.stringify(result, null, 2)}\n`);
  }
}

const [command, first, ...rest] = process.argv.slice(2);

try {
  if (command === "validate" && first !== undefined && rest.length === 0) {
    const path = resolve(first);
    await validateWorkflow(path);
    console.log(`Valid XML/XSD: ${path}`);
  } else if (command === "exec" && first !== undefined) {
    printResult(await runWorkflow(resolve(first), rest));
  } else if (command === "alias" && first !== undefined && rest.length === 1) {
    if (!validAliasName(first)) {
      failUsage(`Invalid alias name '${first}'`);
    } else {
      const target = resolve(rest[0]);
      await validateWorkflow(target);
      const commands = await readCommands();
      const stored = storedWorkflowPath(rest[0]);
      commands[first] = stored;
      await writeCommands(commands);
      console.log(`Alias ${first}: ${stored}`);
    }
  } else if (command === "run" && first !== undefined) {
    if (!validAliasName(first)) {
      failUsage(`Invalid alias name '${first}'`);
    } else {
      const stored = (await readCommands())[first];
      if (stored === undefined) failUsage(`Unknown alias '${first}'`);
      else printResult(await runWorkflow(resolve(stored), rest));
    }
  } else {
    failUsage();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
