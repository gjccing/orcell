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

export async function loadStepFunction(moduleUrl: URL, trace?: Trace): Promise<StepFunction> {
  if (moduleUrl.protocol !== "file:") {
    throw new Error("Unsupported module URL");
  }

  const digest = trace && observeStepSource(import.meta.resolve(moduleUrl.href));
  try {
    return resolveStepFunction(await import(moduleUrl.href));
  } finally {
    if (digest) trace?.stepSource(digest());
  }
}
