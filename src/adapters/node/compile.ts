import { mkdir, writeFile } from "node:fs/promises";
import { access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { selectLoader } from "../../loaders/select.js";
import { canonicalJson, sha256 } from "../../resources/identity.js";
import type { PreparedEnvironment } from "../../resources/types.js";

async function fileExists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch { return false; }
}

/** Each cell's compiled module lives under its environment, so Node can find node_modules. */
export async function compileCell(source: string, name: string, environment: PreparedEnvironment): Promise<string> {
  const hash = sha256(canonicalJson({ source, lang: environment.language, compiler: environment.compiler }));
  const filePath = join(environment.path, "cells", `${hash}.mjs`);
  if (await fileExists(filePath)) return filePath;
  await mkdir(dirname(filePath), { recursive: true });
  const compiled = selectLoader(environment.language).compile(source, name);
  await writeFile(filePath, compiled);
  return filePath;
}
