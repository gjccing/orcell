import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { atomicWrite } from "./resources/fs.js";
import { lockPath, withResourceLock } from "./resources/lock.js";
import { workflowDir } from "./runtime/paths.js";

export const COMMANDS_FILE = "orcell.commands.json";

/** A command name is one token. It cannot be a path. */
export function validAliasName(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && !/[\s/\\]/.test(name);
}

export function commandsPath(): string {
  return resolve(process.cwd(), COMMANDS_FILE);
}

/** Keep a workflow inside this directory relative to `orcell.commands.json`. */
export function storedWorkflowPath(file: string): string {
  const absolute = resolve(file);
  const fromCwd = relative(process.cwd(), absolute);
  if (fromCwd === "" || fromCwd === ".." || fromCwd.startsWith(`..${sep}`) || isAbsolute(fromCwd)) return absolute;
  return fromCwd;
}

function ownStringMap(value: object): Record<string, string> {
  const commands = Object.create(null) as Record<string, string>;
  for (const name of Object.keys(value)) {
    if (!Object.hasOwn(value, name)) continue;
    const stored = (value as Record<string, unknown>)[name];
    if (typeof stored !== "string" || !stored.trim()) {
      throw new Error(`${COMMANDS_FILE} alias '${name}' must be a workflow path`);
    }
    commands[name] = stored;
  }
  return commands;
}

export async function readCommands(): Promise<Record<string, string>> {
  let text: string;
  try {
    text = await readFile(commandsPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null) as Record<string, string>;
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
  return ownStringMap(parsed);
}

export async function writeCommands(commands: Record<string, string>): Promise<void> {
  const sorted = Object.create(null) as Record<string, string>;
  for (const name of Object.keys(commands).sort((a, b) => a.localeCompare(b))) {
    if (!Object.hasOwn(commands, name)) continue;
    sorted[name] = commands[name];
  }
  await atomicWrite(commandsPath(), `${JSON.stringify(sorted, null, 2)}\n`);
}

export function commandPath(commands: Record<string, string>, name: string): string | undefined {
  if (!Object.hasOwn(commands, name)) return undefined;
  return commands[name];
}

/** Record one alias under a cross-process lock so concurrent updates are kept. */
export async function recordAlias(name: string, file: string): Promise<string> {
  const stored = storedWorkflowPath(file);
  await withResourceLock(lockPath(workflowDir(), "alias-commands"), async () => {
    const commands = await readCommands();
    commands[name] = stored;
    await writeCommands(commands);
  });
  return stored;
}
