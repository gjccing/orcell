import { createHash } from "node:crypto";
import { registerHooks } from "node:module";

const generatedModuleSources = new Map<string, string>();
// Keep the source digest for the same lifetime as Node's ESM cache. Never
// substitute a later disk read for the bytes supplied on the original load.
const stepSources = new Map<string, string>();
export function observeStepSource(url: string): () => string {
  ensureResolutionHook();
  if (!stepSources.has(url)) stepSources.set(url, "unavailable");
  return () => stepSources.get(url)!;
}

const PUBLIC_RUNTIME_URL = new URL("./runtime.js", import.meta.url).href;
let hooksRegistered = false;

// Only the standalone exec process owns resolution for the whole run.
// A library host must leave unrelated importers alone.
export function pinCliRuntime() {
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(specifier === "orcell/runtime" ? PUBLIC_RUNTIME_URL : specifier, context);
    },
  });
}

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
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      const source = loaded.source;
      if (stepSources.has(url) && source != null) {
        const bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : source;
        stepSources.set(url, createHash("sha256").update(bytes).digest("hex"));
      }
      return loaded;
    },
    resolve(specifier, context, nextResolve) {
      const parentURL = context.parentURL;
      if (parentURL === undefined) {
        return nextResolve(specifier, context);
      }

      const sourceUrl = generatedModuleSources.get(parentURL);
      if (sourceUrl === undefined) {
        return nextResolve(specifier, context);
      }

      if (specifier === "orcell/runtime") {
        return nextResolve(PUBLIC_RUNTIME_URL, context);
      }

      return nextResolve(specifier, {
        ...context,
        parentURL: sourceUrl,
      });
    },
  });
  hooksRegistered = true;
}
