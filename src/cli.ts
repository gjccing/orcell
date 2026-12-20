#!/usr/bin/env node
import { resolve } from "node:path";
import {
  ApplicationError,
  buildWorkflowFile,
  readRunStatus,
  runWorkflow,
  validateWorkflow,
} from "./app.js";
import {
  commandPath,
  readCommands,
  storedWorkflowPath,
  validAliasName,
  writeCommands,
} from "./alias.js";
import { isCancelled } from "./runtime/errors.js";

const USAGE = `Usage: orcell validate <workflow.xml>
       orcell build <workflow.xml>
       orcell exec <workflow.xml> [arg...]
       orcell alias <name> <workflow.xml>
       orcell run <name> [arg...]
       orcell status <log-file>`;

function failUsage(message?: string): void {
  if (message) console.error(message);
  console.error(USAGE);
  process.exitCode = 2;
}

function printResult(result: unknown): void {
  if (result !== undefined) {
    process.stdout.write(`${typeof result === "string" ? result : JSON.stringify(result, null, 2)}\n`);
  }
}

function exitFor(error: unknown): number {
  if (error instanceof ApplicationError && error.kind === "cancelled") return 130;
  if (isCancelled(error)) return 130;
  return 1;
}

const [command, first, ...rest] = process.argv.slice(2);

try {
  if (command === "validate" && first !== undefined && rest.length === 0) {
    const path = resolve(first);
    await validateWorkflow(path);
    console.log(`Valid XML/XSD: ${path}`);
  } else if (command === "build" && first !== undefined && rest.length === 0) {
    process.stderr.write(`Building ${resolve(first)}\n`);
    const product = await buildWorkflowFile(first);
    process.stdout.write(`${product.programPath}\n`);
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
      const stored = commandPath(await readCommands(), first);
      if (stored === undefined) failUsage(`Unknown alias '${first}'`);
      else printResult(await runWorkflow(resolve(stored), rest));
    }
  } else if (command === "status" && first !== undefined && rest.length === 0) {
    const snapshot = await readRunStatus(first);
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
  } else {
    failUsage();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = exitFor(error);
}
