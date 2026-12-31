import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { getRuntimeContext } from "./runtime-binding.js";

const generatedModuleSources = new Map<string, string>();
// Keep the source digest for the same lifetime as Node's ESM cache. Never
// substitute a later disk read for the bytes supplied on the original load.
const stepSources = new Map<string, string>();
export function observeStepSource(url: string): () => string {
  ensureResolutionHook();
  if (!stepSources.has(url)) stepSources.set(url, "unavailable");
  return () => stepSources.get(url)!;
}

const PUBLIC_RUNTIME_URL = new URL("../runtime.js", import.meta.url).href;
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

  // On older Node versions, a synchronous load hook rejects the empty
  // CommonJS source that an async host loader may legitimately return.
  // Leave loading entirely to preloaded hosts there, reporting opaque sources.
  const preloaded = /(?:^|\s)(?:--(?:experimental-)?loader|--import|--require|-r)(?:=|\s|$)/.test(
    [process.env.NODE_OPTIONS, ...process.execArgv].join(" "),
  );
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (!preloaded || major > 24 || (major === 24 && minor >= 4)) {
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
    });
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parentURL = context.parentURL;
      if (parentURL === undefined) {
        return nextResolve(specifier, context);
      }

      const sourceUrl = generatedModuleSources.get(parentURL);
      if (sourceUrl !== undefined) {
        if (specifier === "orcell/runtime") return nextResolve(PUBLIC_RUNTIME_URL, context);
        return nextResolve(specifier, { ...context, parentURL: sourceUrl });
      }

      // Scope the fallback to this installation’s running tasks, including helpers.
      if (specifier === "orcell/runtime" && getRuntimeContext()) {
        let resolved;
        try {
          resolved = nextResolve(specifier, context);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
          return nextResolve(PUBLIC_RUNTIME_URL, context);
        }
        if (resolved.url !== PUBLIC_RUNTIME_URL) {
          throw new Error(`Conflicting orcell/runtime for ${parentURL}: ${resolved.url} (expected ${PUBLIC_RUNTIME_URL})`);
        }
        return resolved;
      }
      return nextResolve(specifier, context);
    },
  });
  hooksRegistered = true;
}
