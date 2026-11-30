import { readFileSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";

interface WorkerInput {
  state: Record<string, unknown>;
  returns: Record<string, unknown[]>;
}

async function main(): Promise<void> {
  const filename = process.argv[2];
  if (!filename) throw new Error("Missing expression module path");
  const input = JSON.parse(readFileSync(0, "utf8")) as WorkerInput;
  const state: Record<string, unknown> = { ...input.state };
  const wf = {
    getState: (key: string) => state[key],
    getReturn: (name: string) => input.returns[name]?.at(-1),
    getReturns: (name: string) => [...(input.returns[name] ?? [])],
    env: (key: string) => process.env[key],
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
