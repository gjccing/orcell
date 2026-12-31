import { observeStepSource } from "../module-resolution.js";
import type { Trace } from "./observability.js";
import type { InputValues } from "./input-output.js";

export type StepFunction = (
  input: InputValues,
) => unknown | Promise<unknown>;

export function resolveStepFunction(namespace: unknown, name = "default"): StepFunction {
  if (namespace === null || typeof namespace !== "object" || !Object.hasOwn(namespace, name)) {
    throw new Error(`Step module is missing export "${name}"`);
  }

  const target = (namespace as Record<string, unknown>)[name];
  if (typeof target !== "function" || /^class\b/.test(Function.prototype.toString.call(target))) {
    throw new Error(`Step module export "${name}" must be a function callable without new`);
  }
  return target as StepFunction;
}

// Generated callbacks keep the native ESM parent and loader-provided format.
// Accept URL as well for existing artifacts.
type StepModule = { resolve(): string; load(): Promise<unknown> };

export async function loadStepFunction(
  module: URL | StepModule,
  trace?: Trace,
  name = "default",
): Promise<StepFunction> {
  if (module instanceof URL && module.protocol !== "file:" && module.protocol !== "node:") {
    throw new Error("Unsupported module URL");
  }

  const digest = trace && observeStepSource(
    module instanceof URL ? import.meta.resolve(module.href) : module.resolve(),
  );
  try {
    const namespace = await (module instanceof URL ? import(module.href) : module.load());
    return resolveStepFunction(namespace, name);
  } finally {
    if (digest) trace?.stepSource(digest());
  }
}
