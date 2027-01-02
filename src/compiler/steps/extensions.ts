import { runWithoutRuntimeContext } from "../../kernel/runtime-binding.js";
import { expandCommentChildren, isDisabledComment } from "../../language/metadata.js";
import { isWorkflowReference } from "../../language/model.js";
import { CORE_ELEMENTS, METADATA_ELEMENTS, getAttribute, isBlank } from "../../language/syntax.js";
import type { XmlChild, XmlElement } from "../../language/xml.js";
import { resolveFromWorkflow, workflowModuleSpecifier } from "../../module-resolution.js";

const reserved = new Set([...CORE_ELEMENTS, ...METADATA_ELEMENTS, "import", "slot"]);
const namePattern = /^[\p{L}_][\p{L}\p{M}\p{N}_.\-\u00B7]*$/u;

function fail(path: string, node: XmlElement, message: string, cause?: unknown): never {
  const at = node.location ? `:${node.location.line}:${node.location.column}` : "";
  throw new Error(`${path}${at}: ${message}`, { cause });
}

export async function expandExtensions(root: XmlElement, path: string): Promise<XmlElement> {
  if (root.name !== "workflow") return root;
  const imports = expandCommentChildren(root.children).filter(
    (child): child is XmlElement => child.type === "element" && child.name === "import",
  );
  if (!imports.length) return root;

  const tags = new Map<string, string>();
  for (const node of imports) {
    const src = getAttribute(node, "src");
    const alias = getAttribute(node, "as");
    if (!src || isBlank(src)) fail(path, node, "import requires a nonblank src attribute");
    for (const { name } of node.attributes) {
      if (name !== "src" && name !== "as") fail(path, node, `import does not accept attribute ${name}`);
    }
    if (node.children.some(child => child.type !== "comment" && !(child.type === "text" && isBlank(child.value)))) {
      fail(path, node, "import must be empty");
    }
    if (isWorkflowReference(src)) {
      if (alias === undefined || !namePattern.test(alias) || reserved.has(alias)) {
        fail(path, node, "XML import requires a nonreserved tag name in as");
      }
      if (tags.has(alias)) fail(path, node, `Conflicting extension tag "${alias}"`);
      tags.set(alias, src);
    } else {
      if (alias !== undefined) fail(path, node, "JavaScript imports do not accept as");
      await loadModule(path, node, src);
    }
  }
  return expand(root, tags, new Set(imports), path);
}

async function loadModule(path: string, node: XmlElement, src: string): Promise<object> {
  try {
    return await runWithoutRuntimeContext(async () => {
      const url = resolveFromWorkflow(workflowModuleSpecifier(src), path);
      const { default: extension } = await import(url);
      if (!extension || typeof extension !== "object" || Array.isArray(extension)) {
        throw new Error("Expected a default extension object");
      }
      return extension;
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return fail(path, node, `Cannot load extension ${src}: ${message}`, cause);
  }
}

function expand(root: XmlElement, tags: Map<string, string>, imports: Set<XmlElement>, path: string): XmlElement {
  function visit(node: XmlChild): XmlChild[] {
    if (node.type !== "element" || isDisabledComment(node)) return [node];
    if (imports.has(node)) return [];
    if (node.name === "import") fail(path, node, "import is only allowed at the workflow root");
    const src = tags.get(node.name);
    if (src !== undefined) {
      if (getAttribute(node, "src") !== undefined) fail(path, node, `${node.name} does not accept attribute src`);
      node = {
        ...node, name: "step",
        attributes: [...node.attributes, { name: "src", value: src, location: node.location }],
      };
    }
    const children = node.children.flatMap(visit);
    return [{ ...node, children }];
  }
  return visit(root)[0] as XmlElement;
}
