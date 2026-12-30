// Filesystem access for tests that inspect or tamper with run evidence.
import * as fsp from "node:fs/promises";
import { describeRunFile, unlink } from "../../development/lib/run-files.mjs";

export { chmod, mkdtemp, readdir, stat, symlink } from "node:fs/promises";
export { mkdir, readFile, realpath, rename, unlink, writeFile } from "../../development/lib/run-files.mjs";

export async function rm(path, options) {
  if (describeRunFile(path) !== path) return unlink(path);
  return fsp.rm(path, options);
}
