import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runWorkflow, WorkflowStructureError, XmlParseError } from "../dist/index.js";

export async function loadFrontend(entryPath, path) {
  const sourcePath = resolve(path);
  const xml = await readFile(sourcePath, "utf8");
  const result = await runWorkflow(entryPath, { xml, sourcePath });
  if (result.ok) return result.model;
  if (result.kind === "xml") throw new XmlParseError(result.message, result.location);
  throw new WorkflowStructureError(sourcePath, result.issues);
}
