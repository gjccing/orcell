import { jsLoader } from "./js.js";
import { tsLoader } from "./ts.js";
import type { CodeLanguageLoader } from "./types.js";

export function selectLoader(lang: string): CodeLanguageLoader {
  switch (lang.toLowerCase()) {
    case "javascript":
      return jsLoader;
    case "typescript":
      return tsLoader;
    default:
      throw new Error(`Unsupported language '${lang}'; use 'javascript' or 'typescript'`);
  }
}
