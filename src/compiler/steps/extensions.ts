import { runWithoutRuntimeContext } from "../../kernel/runtime-binding.js";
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

type Attributes = Map<string, Map<string, AttributeTransformer>>;
type AttributeImport = { imported: XmlElement; entries: readonly unknown[] };

export async function expandExtensions(root: XmlElement, path: string): Promise<XmlElement> {
  if (root.name !== "workflow") return root;
  const imports = expandCommentChildren(root.children).filter(
    (child): child is XmlElement => child.type === "element" && child.name === "import",
  );
  if (!imports.length) return root;

  const tags = new Map<string, Tag>();
  const attributeImports: AttributeImport[] = [];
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
      registerTag(path, alias, { kind: "alias", src, imported: node }, tags);
    } else {
      if (alias !== undefined) fail(path, node, "JavaScript imports do not accept as");
      const module = await loadModule(path, node, src);
      if (module.tags !== undefined) {
        if (!isRecord(module.tags)) fail(path, node, "Extension tags must be an object");
        for (const [name, transform] of Object.entries(module.tags)) {
          if (typeof transform !== "function") fail(path, node, `Expected a transformer for tag "${name}"`);
          registerTag(path, name, { kind: "js", transform, imported: node }, tags);
        }
      }
      if (module.attributes !== undefined) {
        if (!Array.isArray(module.attributes)) fail(path, node, "Extension attributes must be an array");
        attributeImports.push({ imported: node, entries: module.attributes });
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
      attributes.set(name, transform as AttributeTransformer);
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
    return await runWithoutRuntimeContext(async () => {
      const url = resolveFromWorkflow(workflowModuleSpecifier(src), path);
      const { default: extension } = await import(url);
      if (!isRecord(extension)) {
        throw new Error("Expected a default extension object");
      }
      return extension;
    });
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
    if (node.type !== "element" || isDisabledComment(node)) return [node];
    if (imports.has(node)) return [];
    if (node.name === "import") fail(path, node, "import is only allowed at the workflow root");
    const modifiers = attributes.get(node.name);
    const attribute = modifiers && node.attributes.filter(a => modifiers.has(a.name)).sort(compareAttributes)[0];
    if (attribute) {
      const transform = modifiers!.get(attribute.name)!;
      const key = `attribute ${node.name}.${attribute.name}`;
      return apply(node, key, (input, source) => transform(input, {
        ...source, attribute: frozenAttribute(attribute),
      }), attribute);
    }

    const tag = tags.get(node.name);
    if (tag?.kind === "js") return apply(node, `tag ${node.name}`, tag.transform);
    if (tag?.kind === "alias") {
      if (getAttribute(node, "src") !== undefined) fail(path, node, `${node.name} does not accept attribute src`);
      return visit({
        ...node, name: "step",
        attributes: [...node.attributes, { name: "src", value: tag.src, location: node.location }],
      });
    }
    const children = node.children.flatMap(visit);
    return [{ ...node, children }];
  }

  function apply(
    node: XmlElement, key: string, transform: (input: ExtensionNode, source: ExtensionSource) => unknown,
    attribute?: XmlAttribute,
  ): XmlChild[] {
    const trail = trails.get(node) ?? [];
    if (trail.includes(key)) fail(path, node, `Recursive extension expansion: ${[...trail, key].join(" -> ")}`);
    const next = [...trail, key];
    const originals = new WeakMap<object, XmlChild>();
    const prepared = attribute ? { ...node, attributes: node.attributes.filter(a => a !== attribute) } : node;
    const input = snapshot(prepared, originals) as ExtensionNode;
    originals.delete(input); // A returned root is a new expansion of this node.
    const source = Object.freeze({ sourcePath: path, location: input.location });
    let result: unknown;
    try {
      result = runWithoutRuntimeContext(() => transform(input, source));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return fail(path, node, `${key} transformer failed: ${message}`, cause);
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
      const inheritedTrail = trails.get(expanded);
      if (inheritedTrail) trails.set(replacement, inheritedTrail);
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
      const location = node.location;
      if (output.type === "text" || output.type === "cdata" || output.type === "comment") {
        if (typeof output.value === "string") return { type: output.type, value: output.value, location };
      }
      if (output.type !== "element" || typeof output.name !== "string"
          || !Array.isArray(output.attributes) || !Array.isArray(output.children)) {
        return fail(path, node, `${key} transformer returned an invalid XML node`);
      }
      if (active.has(output)) fail(path, node, `${key} transformer returned a cyclic XML tree`);
      active.add(output);
      const attributes = output.attributes.map(attribute => {
        if (!isRecord(attribute) || typeof attribute.name !== "string" || typeof attribute.value !== "string") {
          return fail(path, node, `${key} transformer returned an invalid XML attribute`);
        }
        return { name: attribute.name, value: attribute.value, location };
      });
      const expanded: XmlElement = {
        type: "element", name: output.name, attributes, children: output.children.map(materialize), location,
      };
      trails.set(expanded, next);
      active.delete(output);
      return expanded;
    }
  }

  const expanded = visit(root);
  if (expanded.length !== 1 || expanded[0].type !== "element") {
    fail(path, root, "Expansion must produce a single workflow root");
  }
  return expanded[0];
}

function frozenAttribute(attribute: XmlAttribute) {
  return Object.freeze({
    ...attribute, location: attribute.location && Object.freeze({ ...attribute.location }),
  });
}

function snapshot(node: XmlChild, originals: WeakMap<object, XmlChild>): ExtensionChild {
  const location = node.location && Object.freeze({ ...node.location });
  const copy: ExtensionChild = node.type === "element"
    ? {
      type: "element", name: node.name, location,
      attributes: Object.freeze([...node.attributes].sort(compareAttributes).map(frozenAttribute)),
      children: Object.freeze(node.children.map(child => snapshot(child, originals))),
    }
    : { ...node, location };
  Object.freeze(copy);
  originals.set(copy, node);
  return copy;
}
