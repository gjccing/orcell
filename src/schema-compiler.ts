import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Ajv2020, type AnySchema } from "ajv/dist/2020.js";
import { tokenizer, tokTypes } from "acorn";
import standalone from "ajv/dist/standalone/index.js";

const dialect = "https://json-schema.org/draft/2020-12/schema";
const documentKey = "urn:orcell:contract";
const meta = new Ajv2020({ strict: false, validateFormats: false, logger: false });

// Walk only schema positions. A property named "$ref", or a literal object
// inside an enum or annotation, is ordinary JSON.
function inspectSchema(node: AnySchema, pointer: string, refs: string[]) {
  if (typeof node === "boolean") return;
  if (node.$schema !== undefined && node.$schema !== dialect) {
    throw new Error("Expected JSON Schema Draft 2020-12");
  }
  // Ajv also supports OpenAPI nullable and async validation. In the standard
  // dialect these are unknown annotations and have no execution semantics.
  delete node.nullable;
  delete node.$async;
  for (const key of ["$ref", "$dynamicRef"]) {
    const ref = node[key];
    if (ref === undefined) continue;
    if (ref !== "" && !ref.startsWith("#")) throw new Error("Expected a same-document schema reference");
    refs.push(pointer);
  }

  for (const key of ["$defs", "definitions", "properties", "patternProperties", "dependentSchemas", "dependencies"]) {
    for (const [name, child] of Object.entries<AnySchema>(node[key] ?? {})) {
      if (key === "dependencies" && Array.isArray(child)) continue;
      const token = encodeURIComponent(name.replaceAll("~", "~0").replaceAll("/", "~1"));
      inspectSchema(child, `${pointer}/${key}/${token}`, refs);
    }
  }
  for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) {
    node[key]?.forEach((child: AnySchema, i: number) => inspectSchema(child, `${pointer}/${key}/${i}`, refs));
  }
  for (const key of ["not", "if", "then", "else", "items", "contains", "propertyNames",
    "additionalProperties", "unevaluatedProperties", "unevaluatedItems", "contentSchema"]) {
    if (node[key] !== undefined) inspectSchema(node[key], `${pointer}/${key}`, refs);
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
  const references: string[] = [];
  inspectSchema(schema, "#", references);
  ajv.addSchema(schema, documentKey);
  const validate = ajv.getSchema(documentKey)!;
  for (const ref of references) ajv.getSchema(documentKey + ref);
  const digest = createHash("sha256").update(source).digest("hex");
  // Ajv's standalone ESM uses require for a few small runtime helpers.
  const module = `import { createRequire } from "node:module";
const require = createRequire(${JSON.stringify(import.meta.url)});
${preserveJsonKeys(standalone.default(ajv, validate))}`;
  return { digest, module };
}
