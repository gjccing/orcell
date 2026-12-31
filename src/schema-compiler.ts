import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Ajv2020, type AnySchema } from "ajv/dist/2020.js";
import { tokenizer, tokTypes } from "acorn";
import standalone from "ajv/dist/standalone/index.js";

const dialect = "https://json-schema.org/draft/2020-12/schema";
const documentKey = "urn:orcell:contract";
const meta = new Ajv2020({ strict: false, validateFormats: false, logger: false });

const schemaMaps = ["$defs", "definitions", "properties", "patternProperties", "dependentSchemas", "dependencies"];
const schemaArrays = ["allOf", "anyOf", "oneOf", "prefixItems"];
const schemaValues = ["not", "if", "then", "else", "items", "contains", "propertyNames",
  "additionalProperties", "unevaluatedProperties", "unevaluatedItems", "contentSchema"];
const objectKeywords = new Set([...schemaMaps, ...schemaValues, "const", "default", "dependentRequired", "$vocabulary"]);

type Resource = { pointer: string; anchors: Map<string, { pointer: string; dynamic: boolean }> };
type Reference = {
  node: Exclude<AnySchema, boolean>;
  keyword: "$ref" | "$dynamicRef";
  pointer: string;
  resource: Resource;
};
type SchemaPositions = { pointers: Set<string>; refs: Reference[]; dynamicAnchors: Map<string, number> };

function normalizePointer(pointer: string) {
  return pointer.split("/").map(token => encodeURIComponent(decodeURIComponent(token))).join("/");
}

// Walk only schema positions. A property named "$ref", or a literal object
// inside an enum or annotation, is ordinary JSON.
function inspectSchema(node: AnySchema, pointer: string, positions: SchemaPositions, resource?: Resource) {
  positions.pointers.add(normalizePointer(pointer));
  if (typeof node === "boolean") return;
  if (resource === undefined || (node.$id && node.$id !== "#")) resource = { pointer, anchors: new Map() };
  if (node.$anchor !== undefined) resource.anchors.set(node.$anchor, { pointer, dynamic: false });
  if (node.$dynamicAnchor !== undefined) {
    const name: string = node.$dynamicAnchor;
    resource.anchors.set(name, { pointer, dynamic: true });
    positions.dynamicAnchors.set(name, (positions.dynamicAnchors.get(name) ?? 0) + 1);
  }
  if (node.$schema !== undefined && node.$schema !== dialect) {
    throw new Error("Expected JSON Schema Draft 2020-12");
  }
  // Ajv also supports OpenAPI nullable and async validation. In the standard
  // dialect these are unknown annotations and have no execution semantics.
  delete node.nullable;
  delete node.$async;
  for (const keyword of ["$ref", "$dynamicRef"] as const) {
    if (node[keyword] !== undefined) positions.refs.push({ node, keyword, pointer, resource });
  }

  for (const key of schemaMaps) {
    for (const [name, child] of Object.entries<AnySchema>(node[key] ?? {})) {
      if (key === "dependencies" && Array.isArray(child)) continue;
      const token = encodeURIComponent(name.replaceAll("~", "~0").replaceAll("/", "~1"));
      inspectSchema(child, `${pointer}/${key}/${token}`, positions, resource);
    }
  }
  for (const key of schemaArrays) {
    node[key]?.forEach((child: AnySchema, i: number) => inspectSchema(child, `${pointer}/${key}/${i}`, positions, resource));
  }
  for (const key of schemaValues) {
    if (node[key] !== undefined) inspectSchema(node[key], `${pointer}/${key}`, positions, resource);
  }

  // Ajv otherwise registers anchors and IDs inside unknown object annotations.
  for (const [key, value] of Object.entries(node)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value) && !objectKeywords.has(key)) {
      Object.defineProperty(node, key, { enumerable: false });
    }
  }

  // Ajv deliberately skips this spelling when enumerating property maps.
  // Keep the original pointer addressable and use an equivalent pattern rule.
  for (const key of ["properties", "patternProperties"]) {
    if (!Object.hasOwn(node[key] ?? {}, "__proto__")) continue;
    const patterns = node.patternProperties ??= {};
    let pattern = key === "properties" ? "^__proto__$" : "(?:__proto__)";
    while (Object.hasOwn(patterns, pattern)) pattern = `(?:${pattern})`;
    patterns[pattern] = { $ref: `${documentKey}${pointer}/${key}/__proto__` };
  }
}

function checkReferences({ pointers, refs, dynamicAnchors }: SchemaPositions) {
  for (const { node, keyword, pointer, resource } of refs) {
    const ref: string = node[keyword];
    if (ref !== "" && !ref.startsWith("#")) throw new Error("Expected a same-document schema reference");
    const fragment = ref.slice(1);
    const anchor = fragment && !fragment.startsWith("/") ? decodeURIComponent(fragment) : undefined;
    const target = anchor === undefined ? undefined : resource.anchors.get(anchor);
    const valid = anchor === undefined
      ? pointers.has(normalizePointer(resource.pointer + fragment))
      : target !== undefined;
    if (!valid) throw new Error(`${keyword} at ${pointer} references a non-schema position: ${ref}`);
    if (keyword !== "$dynamicRef") continue;
    if (anchor !== undefined && target?.dynamic && (dynamicAnchors.get(anchor) ?? 0) > 1) {
      node.$dynamicRef = "#" + anchor;
    } else {
      // Without another dynamic anchor of the same name, rebinding cannot
      // change the target. Ajv would otherwise fall back to the active validator.
      const staticRef = target ? "#" + target.pointer.slice(resource.pointer.length) : ref;
      if (node.$ref === undefined) node.$ref = staticRef;
      else (node.allOf ??= []).push({ $ref: staticRef });
      delete node.$dynamicRef;
    }
  }
}

// Standalone validators embed JSON constants as JavaScript literals. Preserve
// the own data member where JavaScript object initializers use special syntax.
function preserveJsonKeys(source: string) {
  if (!source.includes('"__proto__":')) return source;
  let result = "";
  let offset = 0;
  let previous = "";
  for (const token of tokenizer(source, { ecmaVersion: "latest", sourceType: "module" })) {
    if (token.type === tokTypes.string && source.startsWith('"__proto__":', token.start) && source[token.end] === ":"
      && (previous === "{" || previous === ",")) {
      result += source.slice(offset, token.start) + '["__proto__"]';
      offset = token.end;
    }
    previous = token.type.label;
  }
  return result + source.slice(offset);
}

export async function compileSchema(path: string) {
  const source = await readFile(path, "utf8");
  const schema = JSON.parse(source);
  if (!meta.validateSchema(schema)) throw new Error(meta.errorsText());
  // The compiler registry contains only this document, including for refs to
  // non-keyword locations. Even bundled meta-schemas cannot be cross-file targets.
  const ajv = new Ajv2020({
    meta: false, validateSchema: false, strict: false, validateFormats: false, ownProperties: true,
    code: { source: true, esm: true }, logger: false,
  });
  const positions: SchemaPositions = { pointers: new Set(), refs: [], dynamicAnchors: new Map() };
  inspectSchema(schema, "#", positions);
  checkReferences(positions);
  ajv.addSchema(schema, documentKey);
  const validate = ajv.getSchema(documentKey)!;
  for (const { pointer } of positions.refs) ajv.getSchema(documentKey + pointer);
  const digest = createHash("sha256").update(source).digest("hex");
  // Ajv's standalone ESM uses require for a few small runtime helpers.
  const module = `import { createRequire } from "node:module";
const require = createRequire(${JSON.stringify(import.meta.url)});
${preserveJsonKeys(standalone.default(ajv, validate))}`;
  return { digest, module };
}
