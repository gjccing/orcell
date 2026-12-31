import type { InputValues } from "./input-output.js";

// Only package-owned entries. Node caches their executable code, never inputs,
// live bindings or results. No monitor, user log or process dispatch.
export async function runInternal<T>(entry: URL, input: InputValues): Promise<T> {
  const { default: run } = await import(entry.href);
  return run(input);
}
