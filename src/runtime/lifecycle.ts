import type { RuntimeLogger } from "./executor.js";

/** `/` at the workflow, `/outer/inner` inside nested scopes. */
export function loggedScope(scopes: readonly string[]): string {
  return scopes.length ? `/${scopes.join("/")}` : "/";
}

/** One step. `cell-end` records the elapsed milliseconds, including when the step fails. */
export async function runLoggedStep(
  logger: RuntimeLogger,
  details: Record<string, unknown>,
  body: () => Promise<void>,
): Promise<void> {
  const started = Date.now();
  await logger.write("cell-start", details);
  try {
    await body();
  } finally {
    await logger.write("cell-end", { ...details, duration: Date.now() - started });
  }
}
