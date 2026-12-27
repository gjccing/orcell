import { registerHooks } from "node:module";

const generatedModuleSources = new Map<string, string>();
let hooksRegistered = false;

export function registerGeneratedModules(
  sourceUrl: string,
  moduleUrls: readonly string[],
): void {
  ensureResolutionHook();
  for (const moduleUrl of moduleUrls) {
    generatedModuleSources.set(moduleUrl, sourceUrl);
  }
}

function ensureResolutionHook(): void {
  if (hooksRegistered) {
    return;
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parentURL = context.parentURL;
      if (parentURL === undefined) {
        return nextResolve(specifier, context);
      }

      const sourceUrl = generatedModuleSources.get(parentURL);
      if (sourceUrl === undefined) {
        return nextResolve(specifier, context);
      }

      return nextResolve(specifier, {
        ...context,
        parentURL: sourceUrl,
      });
    },
  });
  hooksRegistered = true;
}
