import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
export { registerGeneratedModules } from "./kernel/module-hooks.js";

// The optional parent argument of import.meta.resolve still needs a Node flag.
// Change only this synchronous lookup and pass through the host's ESM hooks.
export function resolveFromWorkflow(specifier: string, sourcePath: string): string {
  const parentURL = pathToFileURL(sourcePath).href;
  const hook = registerHooks({
    resolve(request, context, nextResolve) {
      return nextResolve(request, context.parentURL === import.meta.url
        ? { ...context, parentURL } : context);
    },
  });
  try {
    return import.meta.resolve(specifier);
  } finally {
    hook.deregister();
  }
}

export function workflowModuleSpecifier(src: string): string {
  if (isAbsolute(src)) return pathToFileURL(src).href;
  if (/^\.{1,2}(?:[\\/]|$)/.test(src)) {
    // Preserve relative host lookups and literal filename characters.
    return src.replace(/[%?#\s]/gu, encodeURIComponent);
  }
  return src;
}

// import.meta.main was added after the minimum supported Node 22.15.
export function isMain(meta: ImportMeta): boolean {
  if (typeof meta.main === "boolean") return meta.main;
  if (!process.argv[1]) return false;
  try {
    return meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
