import { readFileSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { argumentAt, readInput } from "../runtime/context.js";
import { readReturn, readReturns, readState } from "../runtime/path.js";

interface WorkerInput {
  scopes: string[];
  states: Record<string, unknown>[];
  returns: Record<string, unknown[]>;
  args?: string[];
  inputs?: Record<string, unknown>;
}

async function main(): Promise<void> {
  const filename = process.argv[2];
  if (!filename) throw new Error("Missing expression module path");
  const input = JSON.parse(readFileSync(0, "utf8")) as WorkerInput;
  const states = input.states.map((scope) => ({ ...scope }));
  const wf = {
    getState: (path: string) => readState(states, input.scopes, path),
    getReturn: (path: string) => readReturn(input.returns, input.scopes, path),
    getReturns: (path: string) => readReturns(input.returns, input.scopes, path),
    env: (key: string) => process.env[key],
    arg: (index: number) => argumentAt(input.args ?? [], index),
    args: () => [...(input.args ?? [])],
    input: (name: string) => readInput(input.inputs ?? {}, name),
  };
  const mod: unknown = await import(pathToFileURL(filename).href);
  const entry = (mod as { default?: unknown }).default;
  if (typeof entry !== "function") throw new TypeError("Expression must export default function(wf)");
  const value: unknown = await entry(wf);
  writeSync(3, JSON.stringify({ value }));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
