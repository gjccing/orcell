import type { XmlElement } from "./xml.js";

export const COMMENT_ELEMENT = "comment";
export const DESCRIPTION_ELEMENT = "description";

export const METADATA_ELEMENTS = new Set([COMMENT_ELEMENT, DESCRIPTION_ELEMENT]);

export const CONTAINER_CHILDREN = new Set(["input", "scope", "step", "output"]);
export const STEP_CHILDREN = new Set(["input"]);

const coreAttributes = {
  workflow: new Set<string>(),
  scope: new Set(["id", "src"]),
  step: new Set(["id", "src", "export"]),
  input: new Set(["name", "schema"]),
  output: new Set(["name", "schema"]),
};
export const CORE_ELEMENTS = new Set(Object.keys(coreAttributes));
export const ALLOWED_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  ...coreAttributes,
  description: new Set<string>(),
  comment: new Set(["text", "type", "disabled"]),
};

export function getAttribute(element: XmlElement, name: string): string | undefined {
  return element.attributes.find((attribute) => attribute.name === name)?.value;
}

export function isBlank(value: string): boolean {
  return /^[ \t\n\r]*$/.test(value);
}
