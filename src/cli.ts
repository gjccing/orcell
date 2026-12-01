#!/usr/bin/env node
import { resolve } from "node:path";
import { runWorkflow } from "./core/run.js";
import { validateWorkflow } from "./xml/workflow.js";

const [command, file, ...args] = process.argv.slice(2);
const valid = command === "validate" && file !== undefined && args.length === 0
  || command === "run" && file !== undefined;
if (!valid) {
  console.error("Usage: orcell validate <workflow.xml>\n       orcell run <workflow.xml> [arg...]");
  process.exitCode = 2;
} else {
  const path = resolve(file);
  try {
    if (command === "validate") {
      await validateWorkflow(path);
      console.log(`Valid XML/XSD: ${path}`);
    } else {
      const result = await runWorkflow(path, args);
      if (result !== undefined) {
        process.stdout.write(`${typeof result === "string" ? result : JSON.stringify(result, null, 2)}\n`);
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
