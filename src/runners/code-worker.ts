import { readFileSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { argumentAt, readInput } from "../runtime/context.js";
import { readReturn, readReturns, readState, writableStateKey } from "../runtime/path.js";

interface WorkerInput {
  scopes: string[];
  states: Record<string, unknown>[];
  returns: Record<string, unknown[]>;
  args?: string[];
  inputs?: Record<string, unknown>;
}

async function main(): Promise<void> {
  const filename = process.argv[2];
  if (!filename) throw new Error("Missing cell module path");
  const input = JSON.parse(readFileSync(0, "utf8")) as WorkerInput;
  const states = input.states.map((scope) => ({ ...scope }));
  const current = states.at(-1) ?? {};
  const changes: Record<string, unknown> = {};
  const operations: { method: string; key: string; value?: unknown }[] = [];
  const wf = {
    getState: (path: string) => {
      const value = readState(states, input.scopes, path);
      operations.push({ method: "getState", key: path, value });
      return value;
    },
    setState: (path: string, value: unknown) => {
      const key = writableStateKey(path, input.scopes);
      current[key] = value;
      changes[key] = value;
      operations.push({ method: "setState", key: path, value });
    },
    getReturn: (path: string) => readReturn(input.returns, input.scopes, path),
    getReturns: (path: string) => readReturns(input.returns, input.scopes, path),
    env: (key: string) => process.env[key],
    arg: (index: number) => argumentAt(input.args ?? [], index),
    args: () => [...(input.args ?? [])],
    input: (name: string) => readInput(input.inputs ?? {}, name),
  };
  const mod: unknown = await import(pathToFileURL(filename).href);
  const entry = (mod as { default?: unknown }).default;
  if (typeof entry !== "function") throw new TypeError("Code cell must export default function(wf)");
  const value: unknown = await entry(wf);
  // fd 3 carries the control payload, separate from user stdout and stderr.
  writeSync(3, JSON.stringify({ value, changes, operations }));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
