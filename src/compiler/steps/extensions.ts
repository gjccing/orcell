import { expandCommentChildren, isDisabledComment } from "../../language/metadata.js";
import { isWorkflowReference } from "../../language/model.js";
import { ALLOWED_ATTRIBUTES, CORE_ELEMENTS, METADATA_ELEMENTS, getAttribute, isBlank } from "../../language/syntax.js";
import type { AttributeTransformer, ExtensionChild, ExtensionModule, ExtensionNode, ExtensionSource, TagTransformer } from "../extension-api.js";
import type { SourceLocation, XmlAttribute, XmlChild, XmlElement } from "../../language/xml.js";
import { resolveFromWorkflow, workflowModuleSpecifier } from "../../module-resolution.js";

const reserved = new Set([...CORE_ELEMENTS, ...METADATA_ELEMENTS, "import", "slot"]);
const namePattern = /^[\p{L}_][\p{L}\p{M}\p{N}_.\-\u00B7]*$/u;

function fail(path: string, node: { location?: SourceLocation }, message: string, cause?: unknown): never {
  const at = node.location ? `:${node.location.line}:${node.location.column}` : "";
  throw new Error(`${node.location?.sourcePath ?? path}${at}: ${message}`, { cause });
}

type Tag = { kind: "alias"; src: string; imported: XmlElement }
  | { kind: "js"; transform: TagTransformer; imported: XmlElement };

type RegisteredAttribute = { transform: AttributeTransformer; imported: XmlElement };
type Attributes = Map<string, Map<string, RegisteredAttribute>>;
type AttributeImport = { imported: XmlElement; entries: readonly unknown[] };

export function collectImports(root: XmlElement): XmlElement[] {
  const imports: XmlElement[] = [];
  if (root.name === "workflow") scan(root.children);
  return imports;

  function scan(children: XmlChild[]) {
    for (const child of children) {
      if (child.type !== "element") continue;
      if (child.name === "import") imports.push(child);
      else if (child.name === "comment" && !isDisabledComment(child)) scan(child.children);
    }
  }
}

export async function expandExtensions(root: XmlElement, path: string, imports: XmlElement[]): Promise<XmlElement> {
  const tags = new Map<string, Tag>();
  const attributeImports: AttributeImport[] = [];
  for (const node of imports) {
    const src = getAttribute(node, "src");
    const alias = getAttribute(node, "as");
    if (!src || isBlank(src)) fail(path, node, "import requires a nonblank src attribute");
    for (const { name } of node.attributes) {
      if (name !== "src" && name !== "as") fail(path, node, `import does not accept attribute ${name}`);
    }
    if (expandCommentChildren(node.children).some(child => child.type !== "comment" && !(child.type === "text" && isBlank(child.value)))) {
      fail(path, node, "import must be empty");
    }
    if (isWorkflowReference(src)) {
      if (alias === undefined || !namePattern.test(alias) || reserved.has(alias)) {
        fail(path, node, "XML import requires a nonreserved tag name in as");
      }
      registerTag(path, alias, { kind: "alias", src, imported: node }, tags);
    } else {
      if (alias !== undefined) fail(path, node, "JavaScript imports do not accept as");
      const { tags: registeredTags, attributes } = await loadModule(path, node, src);
      if (registeredTags !== undefined) {
        if (!isRecord(registeredTags)) fail(path, node, "Extension tags must be an object");
        for (const [name, transform] of Object.entries(registeredTags)) {
          if (typeof transform !== "function") fail(path, node, `Expected a transformer for tag "${name}"`);
          registerTag(path, name, { kind: "js", transform, imported: node }, tags);
        }
      }
      if (attributes !== undefined) {
        if (!Array.isArray(attributes)) fail(path, node, "Extension attributes must be an array");
        attributeImports.push({ imported: node, entries: attributes });
      }
    }
  }
  return expand(root, tags, registerAttributes(path, attributeImports, tags), new Set(imports), path);
}

function registerTag(path: string, name: string, tag: Tag, tags: Map<string, Tag>) {
  if (!namePattern.test(name) || reserved.has(name)) fail(path, tag.imported, `Invalid or reserved extension tag "${name}"`);
  if (tags.has(name)) fail(path, tag.imported, `Conflicting extension tag "${name}"`);
  tags.set(name, tag);
}

function registerAttributes(path: string, modules: AttributeImport[], tags: Map<string, Tag>): Attributes {
  const targets: Attributes = new Map();
  for (const { imported, entries } of modules) {
    for (const registration of entries) {
      if (!isRecord(registration) || typeof registration.tag !== "string"
          || typeof registration.name !== "string" || typeof registration.transform !== "function") {
        fail(path, imported, "Expected an attribute registration with tag, name and transform");
      }
      const { tag, name, transform } = registration;
      if (!CORE_ELEMENTS.has(tag) && !tags.has(tag)) fail(path, imported, `Unknown attribute target tag "${tag}"`);
      if (!namePattern.test(name) || name === "xmlns" || (CORE_ELEMENTS.has(tag) && ALLOWED_ATTRIBUTES[tag].has(name))) {
        fail(path, imported, `Invalid or reserved attribute "${name}" for tag "${tag}"`);
      }
      let attributes = targets.get(tag);
      if (!attributes) targets.set(tag, attributes = new Map());
      if (attributes.has(name)) fail(path, imported, `Conflicting attribute "${name}" for tag "${tag}"`);
      attributes.set(name, { transform: transform as AttributeTransformer, imported });
    }
  }
  return targets;
}

function compareAttributes(a: XmlAttribute, b: XmlAttribute) {
  return a.name < b.name ? -1 : Number(a.name > b.name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

async function loadModule(path: string, node: XmlElement, src: string): Promise<ExtensionModule> {
  try {
    const url = resolveFromWorkflow(workflowModuleSpecifier(src), path);
    const { default: extension } = await import(url);
    if (!isRecord(extension)) throw new Error("Expected a default extension object");
    return extension;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return fail(path, node, `Cannot load extension ${src}: ${message}`, cause);
  }
}

function expand(
  root: XmlElement, tags: Map<string, Tag>, attributes: Attributes, imports: Set<XmlElement>, path: string,
): XmlElement {
  const trails = new WeakMap<XmlElement, readonly string[]>();

  function visit(node: XmlChild): XmlChild[] {
    if (node.type !== "element" || node.name === "description" || isDisabledComment(node)) return [node];
    if (imports.has(node)) return node.children;
    if (node.name === "import") fail(path, node, "import is only allowed at the workflow root");
    const modifiers = attributes.get(node.name);
    const attribute = modifiers && node.attributes.filter(a => modifiers.has(a.name)).sort(compareAttributes)[0];
    if (attribute) {
      if (CORE_ELEMENTS.has(node.name)) {
        for (const other of node.attributes) {
          if (!ALLOWED_ATTRIBUTES[node.name].has(other.name) && !modifiers!.has(other.name)) {
            fail(path, other, `${node.name} does not accept attribute ${other.name}`);
          }
        }
      }
      const { imported, transform } = modifiers!.get(attribute.name)!;
      const key = `attribute ${node.name}.${attribute.name}`;
      return apply(node, key, imported, (input, source) => transform(input, Object.freeze({
        ...source, attribute: frozenAttribute(attribute),
      })), attribute);
    }

    const tag = tags.get(node.name);
    if (tag?.kind === "js") return apply(node, `tag ${node.name}`, tag.imported, tag.transform);
    if (tag?.kind === "alias") {
      if (getAttribute(node, "src") !== undefined) fail(path, node, `${node.name} does not accept attribute src`);
      const scope = {
        ...node, name: "scope",
        attributes: [...node.attributes, { name: "src", value: tag.src, location: node.location }],
      };
      inheritTrail(node, scope);
      return visit(scope);
    }
    // Core validation will diagnose unknown elements and their content.
    if (!reserved.has(node.name)) return [node];
    const children = node.children.flatMap(visit);
    return [{ ...node, children }];
  }

  function inheritTrail(from: XmlElement, to: XmlElement) {
    const trail = trails.get(from);
    if (trail) trails.set(to, trail);
  }

  function apply(
    node: XmlElement, key: string, imported: XmlElement,
    transform: (input: ExtensionNode, source: ExtensionSource) => unknown,
    attribute?: XmlAttribute,
  ): XmlChild[] {
    const trail = trails.get(node) ?? [];
    if (trail.includes(key)) fail(path, node, `Recursive extension expansion: ${[...trail, key].join(" -> ")}`);
    const next = [...trail, key];
    const originals = new WeakMap<object, XmlChild>();
    const positions = new WeakMap<object, SourceLocation>();
    const prepared = attribute ? { ...node, attributes: node.attributes.filter(a => a !== attribute) } : node;
    const input = snapshot(prepared, originals, positions) as ExtensionNode;
    originals.delete(input); // A returned root is a new expansion of this node.
    const source = Object.freeze({ sourcePath: path, location: input.location });
    let result: unknown;
    try {
      result = transform(input, source);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const at = imported.location ? `:${imported.location.line}:${imported.location.column}` : "";
      return fail(path, node, `${key} transformer failed: ${message} (imported at ${path}${at})`, cause);
    }
    if (result instanceof Promise) {
      void result.catch(() => {});
      fail(path, node, `${key} transformer must return synchronously`);
    }
    let remove: unknown;
    if (attribute && isRecord(result) && "node" in result) {
      remove = result.remove;
      result = result.node;
    }
    const outputs = !attribute && Array.isArray(result) ? result : [result];
    const active = new Set<object>();
    let continuations = 0;
    return outputs.flatMap(output => {
      const expanded = materialize(output);
      if (expanded.type !== "element") fail(path, node, `${key} transformer must return Workflow elements`);
      return visit(attribute ? keepAttributes(expanded) : expanded);
    });

    function keepAttributes(expanded: XmlElement) {
      if (continuations > 1 || (continuations && remove !== undefined)) {
        fail(path, node, `${key} must preserve a single input node when wrapping it`);
      }
      if (continuations) return expanded;
      if (remove !== undefined && (!Array.isArray(remove) || remove.some(name =>
        !prepared.attributes.some(a => a.name === name)))) {
        fail(path, node, `${key} remove must list existing unconsumed attributes`);
      }
      const dropped = new Set(remove as string[] | undefined);
      const targets = attributes.get(node.name);
      for (const { name } of prepared.attributes) {
        if (targets?.has(name) && (expanded.name !== node.name || dropped.has(name))) {
          fail(path, node, `${key} conflicts with pending attribute "${name}"`);
        }
      }
      const inherited = new Map(prepared.attributes.filter(a => !dropped.has(a.name)).map(a => [a.name, a]));
      for (const a of expanded.attributes) inherited.set(a.name, a);
      const replacement = { ...expanded, attributes: [...inherited.values()] };
      inheritTrail(expanded, replacement);
      return replacement;
    }

    function materialize(output: unknown): XmlChild {
      if (!isRecord(output)) return fail(path, node, `${key} transformer returned an invalid XML node`);
      if (attribute && output === input) {
        continuations++;
        trails.set(prepared, next);
        return prepared;
      }
      const original = originals.get(output);
      if (original) return original;
      const location = originalPosition(output.location);
      if (output.type === "text" || output.type === "cdata" || output.type === "comment") {
        if (typeof output.value === "string") return { type: output.type, value: output.value, location };
      }
      if (output.type === "processing-instruction" && typeof output.target === "string"
          && typeof output.value === "string") {
        return { type: output.type, target: output.target, value: output.value, location };
      }
      if (output.type !== "element" || typeof output.name !== "string"
          || !Array.isArray(output.attributes) || !Array.isArray(output.children)) {
        return fail(path, node, `${key} transformer returned an invalid XML node`);
      }
      if (active.has(output)) fail(path, node, `${key} transformer returned a cyclic XML tree`);
      active.add(output);
      const seen = new Set<string>();
      const attributes = output.attributes.map(attribute => {
        if (!isRecord(attribute) || typeof attribute.name !== "string" || typeof attribute.value !== "string") {
          return fail(path, node, `${key} transformer returned an invalid XML attribute`);
        }
        const location = originalPosition(attribute.location);
        if (seen.has(attribute.name)) fail(path, { location }, `${key} transformer returned duplicate attribute "${attribute.name}"`);
        seen.add(attribute.name);
        return { name: attribute.name, value: attribute.value, location };
      });
      const expanded: XmlElement = {
        type: "element", name: output.name, attributes, children: output.children.map(materialize), location,
      };
      trails.set(expanded, next);
      active.delete(output);
      return expanded;
    }

    function originalPosition(location: unknown): SourceLocation | undefined {
      return (location && typeof location === "object" ? positions.get(location) : undefined) ?? node.location;
    }
  }

  const expanded = visit(root);
  if (expanded.length !== 1 || expanded[0].type !== "element") {
    fail(path, root, "Expansion must produce a single workflow root");
  }
  return expanded[0];
}

function frozenPosition(location?: SourceLocation, positions?: WeakMap<object, SourceLocation>) {
  if (!location) return undefined;
  const copy = Object.freeze({ ...location });
  positions?.set(copy, location);
  return copy;
}

function frozenAttribute(attribute: XmlAttribute, positions?: WeakMap<object, SourceLocation>) {
  return Object.freeze({ ...attribute, location: frozenPosition(attribute.location, positions) });
}

function snapshot(
  node: XmlChild, originals: WeakMap<object, XmlChild>, positions: WeakMap<object, SourceLocation>,
): ExtensionChild {
  const location = frozenPosition(node.location, positions);
  const copy: ExtensionChild = node.type === "element"
    ? {
      type: "element", name: node.name, location,
      attributes: Object.freeze([...node.attributes].sort(compareAttributes).map(a => frozenAttribute(a, positions))),
      children: Object.freeze(node.children.map(child => snapshot(child, originals, positions))),
    }
    : { ...node, location };
  Object.freeze(copy);
  originals.set(copy, node);
  return copy;
}
