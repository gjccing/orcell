import { expandCommentChildren, isDisabledComment } from "../../language/metadata.js";
import { isWorkflowReference } from "../../language/model.js";
import { getAttribute, isBlank } from "../../language/syntax.js";
import type { XmlChild, XmlElement } from "../../language/xml.js";

export type SlotFills = Map<string, XmlChild[]>;

function fail(path: string, node: XmlElement, message: string): never {
  path = node.location?.sourcePath ?? path;
  const at = node.location ? `:${node.location.line}:${node.location.column}` : "";
  throw new Error(`${path}${at}: ${message}`);
}

function slotName(path: string, node: XmlElement): string {
  for (const { name } of node.attributes) {
    if (name !== "name") fail(path, node, `slot does not accept attribute ${name}`);
  }
  const name = getAttribute(node, "name");
  if (name !== undefined && isBlank(name)) fail(path, node, "slot name must not be blank");
  return name ?? "";
}

function label(name: string) {
  return name ? `slot "${name}"` : "default slot";
}

function trivia(node: XmlChild): boolean {
  return node.type === "comment" || (node.type === "text" && isBlank(node.value));
}

export function composeSlots(
  root: XmlElement, path: string, fills: SlotFills | undefined, calls: Map<XmlElement, SlotFills>,
): XmlElement {
  if (root.name !== "workflow") return root;
  const declared = new Set<string>();

  function substitute(container: XmlElement): XmlElement {
    const children = container.children.flatMap((node): XmlChild[] => {
      if (node.type !== "element" || isDisabledComment(node)) return [node];
      if (node.name === "slot") {
        const name = slotName(path, node);
        if (expandCommentChildren(node.children).some(child => !trivia(child))) fail(path, node, "Slot declarations must be empty");
        if (declared.has(name)) fail(path, node, `Duplicate declaration of ${label(name)}`);
        declared.add(name);
        return [...node.children, ...(fills?.get(name) ?? [])];
      }
      return [(node.name === "scope" && getAttribute(node, "src") === undefined) || node.name === "comment" ? substitute(node) : node];
    });
    return withChildren(container, children);
  }

  function splitCalls(node: XmlElement): XmlElement {
    if (isDisabledComment(node)) return node;
    const src = node.name === "scope" && getAttribute(node, "src");
    if (src && isWorkflowReference(src)) {
      const fills: SlotFills = new Map();
      const origin = node.location?.sourcePath ?? path;
      const { kept, payload } = partition(node.children, fills, origin);
      if (payload.length) fills.set("", payload.map(child => fromSource(child, origin)));
      const scope = withChildren(node, kept);
      if (fills.size) calls.set(scope, fills);
      return scope;
    }
    return withChildren(node, node.children.map(child => child.type === "element" ? splitCalls(child) : child));
  }

  const composed = substitute(root);
  for (const name of fills?.keys() ?? []) {
    if (!declared.has(name)) fail(path, root, `Undeclared ${label(name)}`);
  }
  return splitCalls(composed);
}

function partition(children: XmlChild[], fills: SlotFills, path: string) {
  const kept: XmlChild[] = [];
  const payload: XmlChild[] = [];
  for (const child of children) {
    if (child.type !== "element" || child.name === "input" || isDisabledComment(child)) {
      kept.push(child);
    } else if (child.name === "slot") {
      const name = slotName(path, child);
      if (!name) fail(path, child, "Use unwrapped children to fill the default slot");
      if (fills.has(name)) fail(path, child, `Duplicate fill for ${label(name)}`);
      fills.set(name, child.children.map(node => fromSource(node, path)));
    } else if (child.name === "comment") {
      const nested = partition(child.children, fills, path);
      kept.push(withChildren(child, nested.kept));
      if (nested.payload.length) payload.push(withChildren(child, nested.payload));
    } else {
      payload.push(child);
    }
  }
  return { kept, payload };
}

function withChildren(node: XmlElement, children: XmlChild[]): XmlElement {
  return children.length === node.children.length && children.every((child, i) => child === node.children[i])
    ? node
    : { ...node, children };
}

// Only transplanted XML needs an explicit logical parent. Keep an earlier
// origin when a supplied step, in turn, supplies nodes to another template.
function fromSource(node: XmlChild, path: string): XmlChild {
  const location = node.location && { sourcePath: path, ...node.location };
  if (node.type !== "element") return { ...node, location };
  return {
    ...node, location,
    attributes: node.attributes.map(attribute => ({
      ...attribute, location: attribute.location && { sourcePath: path, ...attribute.location },
    })),
    children: node.children.map(child => fromSource(child, path)),
  };
}
