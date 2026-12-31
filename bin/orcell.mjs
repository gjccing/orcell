#!/usr/bin/env node
import { resolveFromWorkflow } from "../dist/module-resolution.js";

const [, , command, file] = process.argv;
let cli = new URL("../dist/cli.js", import.meta.url);
if (file && ["exec", "build", "validate"].includes(command)) {
  try {
    // Enter the selected installation directly, never its dispatching bin.
    const runtime = resolveFromWorkflow("orcell/runtime", file);
    cli = new URL("./cli.js", runtime);
  } catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND" || !error.message.includes("package 'orcell'")) {
      throw error;
    }
  }
}
const selected = await import(cli.href);
// Earlier installations run their CLI as an import side effect.
await selected.runCli?.();
