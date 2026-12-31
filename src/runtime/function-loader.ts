import { observeStepSource } from "../module-resolution.js";
import type { Trace } from "./observability.js";
import type { InputValues } from "./input-output.js";

export type StepFunction = (
  input: InputValues,
) => unknown | Promise<unknown>;

export function resolveStepFunction(moduleNamespace: unknown): StepFunction {
  if (moduleNamespace === null || typeof moduleNamespace !== "object") {
    throw new Error("Step module is missing a default export");
  }

  if (!Object.hasOwn(moduleNamespace, "default")) {
    throw new Error("Step module is missing a default export");
  }

  const defaultExport = (moduleNamespace as { default: unknown }).default;
  if (typeof defaultExport !== "function") {
    throw new Error("Step module default export must be a function");
  }

  return defaultExport as StepFunction;
}

// Generated callbacks keep the native ESM parent and loader-provided format.
// Accept URL as well for existing artifacts.
type StepModule = { resolve(): string; load(): Promise<unknown> };

export async function loadStepFunction(module: URL | StepModule, trace?: Trace): Promise<StepFunction> {
  if (module instanceof URL && module.protocol !== "file:" && module.protocol !== "node:") {
    throw new Error("Unsupported module URL");
  }

  const digest = trace && observeStepSource(
    module instanceof URL ? import.meta.resolve(module.href) : module.resolve(),
  );
  try {
    const namespace = await (module instanceof URL ? import(module.href) : module.load());
    return resolveStepFunction(namespace);
  } finally {
    if (digest) trace?.stepSource(digest());
  }
}
