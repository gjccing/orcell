import { isWorkflowReference } from "./core-model.js";
import {
  COMMENT_ELEMENT,
  DESCRIPTION_ELEMENT,
  isDisabledComment,
  unwrapComments,
} from "./metadata.js";
import type {
  SourceLocation,
  XmlChild,
  XmlDocument,
  XmlElement,
} from "./xml-parse.js";

export type StructureIssueCode =
  | "root-not-workflow"
  | "workflow-attribute"
  | "nested-workflow"
  | "unknown-element"
  | "unknown-attribute"
  | "illegal-child"
  | "unexpected-text"
  | "duplicate-node-id"
  | "duplicate-input-name"
  | "missing-input-name"
  | "missing-output-expression"
  | "multiple-unnamed-outputs"
  | "mixed-outputs"
  | "duplicate-output-name"
  | "workflow-export"
  | "missing-step-source"
  | "empty-attribute-value"
  | "missing-comment-text"
  | "invalid-comment-disabled"
  | "unsupported-doctype"
  | "unsupported-processing-instruction";

export type StructureIssue = {
  code: StructureIssueCode;
  message: string;
  location?: SourceLocation;
  element?: string;
};

export type StructureValidationResult = {
  ok: boolean;
  issues: StructureIssue[];
};

const CORE_ELEMENTS = new Set([
  "workflow",
  "scope",
  "step",
  "input",
  "output",
]);

const METADATA_ELEMENTS = new Set([COMMENT_ELEMENT, DESCRIPTION_ELEMENT]);

const CONTAINER_CHILDREN = new Set(["input", "scope", "step", "output"]);
const STEP_CHILDREN = new Set(["input"]);

const ALLOWED_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  workflow: new Set(),
  scope: new Set(["id"]),
  step: new Set(["id", "src", "export"]),
  input: new Set(["name", "schema"]),
  output: new Set(["name", "schema"]),
  description: new Set(),
  comment: new Set(["text", "type", "disabled"]),
};

export function validateWorkflowStructure(
  document: XmlDocument,
): StructureValidationResult {
  const issues: StructureIssue[] = [];
  validateDocumentMarkup(document, issues);
  const root = document.root;

  if (root.name !== "workflow") {
    issues.push({
      code: "root-not-workflow",
      message: `Root element must be workflow, found ${root.name}`,
      location: root.location,
      element: root.name,
    });
    return { ok: false, issues };
  }

  validateMetadataTree(root, issues);
  validateWorkflow(unwrapComments(root), issues);
  return { ok: issues.length === 0, issues };
}

function validateWorkflow(element: XmlElement, issues: StructureIssue[]): void {
  for (const attribute of element.attributes) {
    issues.push({
      code: "workflow-attribute",
      message: `workflow does not accept attribute ${attribute.name}`,
      location: attribute.location ?? element.location,
      element: "workflow",
    });
  }

  validateContainer(element, issues);
}

function validateContainer(
  element: XmlElement,
  issues: StructureIssue[],
): void {
  const seenIds = new Set<string>();
  const seenInputNames = new Set<string>();
  const outputs: XmlElement[] = [];

  for (const child of element.children) {
    if (child.type === "comment") {
      continue;
    }

    if (child.type === "processing-instruction") {
      continue;
    }

    if (child.type === "cdata" || (child.type === "text" && !isBlank(child.value))) {
      issues.push({
        code: "unexpected-text",
        message: `${element.name} cannot contain character data outside input or output`,
        location: child.location ?? element.location,
        element: element.name,
      });
      continue;
    }

    if (child.type !== "element") {
      continue;
    }

    if (child.name === "workflow") {
      issues.push({
        code: "nested-workflow",
        message: "Nested workflow elements are not allowed",
        location: child.location,
        element: "workflow",
      });
      validateUnknownOrNested(child, issues);
      continue;
    }

    if (child.name === DESCRIPTION_ELEMENT) {
      validateDescription(child, issues);
      continue;
    }

    if (!CORE_ELEMENTS.has(child.name)) {
      issues.push({
        code: "unknown-element",
        message: `Unknown element ${child.name}`,
        location: child.location,
        element: child.name,
      });
      validateUnknownOrNested(child, issues);
      continue;
    }

    if (!CONTAINER_CHILDREN.has(child.name)) {
      issues.push({
        code: "illegal-child",
        message: `${child.name} is not allowed inside ${element.name}`,
        location: child.location,
        element: child.name,
      });
      continue;
    }

    if (child.name === "input") {
      validateInput(child, seenInputNames, issues);
      continue;
    }

    if (child.name === "output") {
      outputs.push(child);
      validateOutputElement(child, issues);
      continue;
    }

    if (child.name === "step") {
      validateExecutableId(child, seenIds, issues);
      validateStep(child, issues);
      continue;
    }

    validateExecutableId(child, seenIds, issues);
    validateScope(child, issues);
  }

  validateOutputs(outputs, element, issues);
}

function validateScope(element: XmlElement, issues: StructureIssue[]): void {
  validateKnownAttributes(element, issues);
  validateNonBlankAttribute(element, "id", issues);
  validateContainer(element, issues);
}

function validateStep(element: XmlElement, issues: StructureIssue[]): void {
  validateKnownAttributes(element, issues);
  validateNonBlankAttribute(element, "id", issues);
  validateNonBlankAttribute(element, "src", issues);
  validateNonBlankAttribute(element, "export", issues);

  const seenInputNames = new Set<string>();

  for (const child of element.children) {
    if (child.type === "comment" || child.type === "processing-instruction") {
      continue;
    }

    if (child.type === "cdata" || (child.type === "text" && !isBlank(child.value))) {
      issues.push({
        code: "unexpected-text",
        message: "step does not accept inline source; use the src attribute",
        location: child.location ?? element.location,
        element: "step",
      });
      continue;
    }

    if (child.type !== "element") {
      continue;
    }

    if (child.name === "workflow") {
      issues.push({
        code: "nested-workflow",
        message: "Nested workflow elements are not allowed",
        location: child.location,
        element: "workflow",
      });
      validateUnknownOrNested(child, issues);
      continue;
    }

    if (child.name === DESCRIPTION_ELEMENT) {
      issues.push({
        code: "illegal-child",
        message: `${child.name} is not allowed inside step`,
        location: child.location,
        element: child.name,
      });
      validateDescription(child, issues);
      continue;
    }

    if (!CORE_ELEMENTS.has(child.name)) {
      issues.push({
        code: "unknown-element",
        message: `Unknown element ${child.name}`,
        location: child.location,
        element: child.name,
      });
      validateUnknownOrNested(child, issues);
      continue;
    }

    if (!STEP_CHILDREN.has(child.name)) {
      issues.push({
        code: "illegal-child",
        message: `${child.name} is not allowed inside step`,
        location: child.location,
        element: child.name,
      });
      if (child.name === "scope" || child.name === "step") {
        validateUnknownOrNested(child, issues);
      }
      continue;
    }

    validateInput(child, seenInputNames, issues);
  }

  const src = getAttribute(element, "src");
  if (src !== undefined && isWorkflowReference(src) && getAttribute(element, "export") !== undefined) {
    issues.push({
      code: "workflow-export",
      message: "Workflow references do not accept export",
      location: element.location,
      element: "step",
    });
  }
  if (src === undefined) {
    issues.push({
      code: "missing-step-source",
      message: "step requires a src attribute",
      location: element.location,
      element: "step",
    });
  }
}

function validateInput(
  element: XmlElement,
  seenInputNames: Set<string>,
  issues: StructureIssue[],
): void {
  validateKnownAttributes(element, issues);
  validateNonBlankAttribute(element, "schema", issues);
  validateExpressionContainer(element, issues);

  const name = getAttribute(element, "name");
  if (name === undefined) {
    issues.push({
      code: "missing-input-name",
      message: "input requires a name attribute",
      location: element.location,
      element: "input",
    });
    return;
  }

  validateNonBlankAttribute(element, "name", issues);

  if (seenInputNames.has(name)) {
    issues.push({
      code: "duplicate-input-name",
      message: `Duplicate input name ${name}`,
      location: element.location,
      element: "input",
    });
    return;
  }

  seenInputNames.add(name);
}

function validateOutputElement(
  element: XmlElement,
  issues: StructureIssue[],
): void {
  validateKnownAttributes(element, issues);
  validateNonBlankAttribute(element, "name", issues);
  validateNonBlankAttribute(element, "schema", issues);
  validateExpressionContainer(element, issues);

  if (!hasSourceContent(element)) {
    issues.push({
      code: "missing-output-expression",
      message: "output requires expression source",
      location: element.location,
      element: "output",
    });
  }
}

function validateOutputs(
  outputs: XmlElement[],
  owner: XmlElement,
  issues: StructureIssue[],
): void {
  const named = outputs.filter((output) => getAttribute(output, "name") !== undefined);
  const unnamed = outputs.filter((output) => getAttribute(output, "name") === undefined);

  if (unnamed.length > 1) {
    issues.push({
      code: "multiple-unnamed-outputs",
      message: `${owner.name} cannot declare more than one unnamed output`,
      location: unnamed[1]?.location ?? owner.location,
      element: owner.name,
    });
  }

  if (named.length > 0 && unnamed.length > 0) {
    issues.push({
      code: "mixed-outputs",
      message: `${owner.name} cannot mix named and unnamed outputs`,
      location: owner.location,
      element: owner.name,
    });
  }

  const seenNames = new Set<string>();
  for (const output of named) {
    const name = getAttribute(output, "name");
    if (name === undefined) {
      continue;
    }
    if (seenNames.has(name)) {
      issues.push({
        code: "duplicate-output-name",
        message: `Duplicate output name ${name}`,
        location: output.location,
        element: "output",
      });
      continue;
    }
    seenNames.add(name);
  }
}

function validateExpressionContainer(
  element: XmlElement,
  issues: StructureIssue[],
): void {
  for (const child of element.children) {
    if (
      child.type === "comment" ||
      child.type === "processing-instruction" ||
      child.type === "text" ||
      child.type === "cdata"
    ) {
      continue;
    }

    if (child.type !== "element") {
      continue;
    }

    if (child.name === "workflow") {
      issues.push({
        code: "nested-workflow",
        message: "Nested workflow elements are not allowed",
        location: child.location,
        element: "workflow",
      });
    } else if (child.name === DESCRIPTION_ELEMENT || CORE_ELEMENTS.has(child.name)) {
      issues.push({
        code: "illegal-child",
        message: `${child.name} is not allowed inside ${element.name}`,
        location: child.location,
        element: child.name,
      });
    } else {
      issues.push({
        code: "unknown-element",
        message: `Unknown element ${child.name}`,
        location: child.location,
        element: child.name,
      });
    }

    if (child.name === DESCRIPTION_ELEMENT) {
      validateDescription(child, issues);
      continue;
    }

    validateUnknownOrNested(child, issues);
  }
}

function validateDescription(
  element: XmlElement,
  issues: StructureIssue[],
): void {
  validateKnownAttributes(element, issues);

  for (const child of element.children) {
    if (child.type !== "element") {
      continue;
    }

    if (child.name === "workflow") {
      issues.push({
        code: "nested-workflow",
        message: "Nested workflow elements are not allowed",
        location: child.location,
        element: "workflow",
      });
    } else if (
      CORE_ELEMENTS.has(child.name) ||
      child.name === DESCRIPTION_ELEMENT
    ) {
      issues.push({
        code: "illegal-child",
        message: `${child.name} is not allowed inside description`,
        location: child.location,
        element: child.name,
      });
    } else {
      issues.push({
        code: "unknown-element",
        message: `Unknown element ${child.name}`,
        location: child.location,
        element: child.name,
      });
    }

    validateUnknownOrNested(child, issues);
  }
}

function validateKnownAttributes(
  element: XmlElement,
  issues: StructureIssue[],
): void {
  const allowed = ALLOWED_ATTRIBUTES[element.name];
  if (allowed === undefined) {
    return;
  }

  for (const attribute of element.attributes) {
    if (!allowed.has(attribute.name)) {
      issues.push({
        code: "unknown-attribute",
        message: `${element.name} does not accept attribute ${attribute.name}`,
        location: attribute.location ?? element.location,
        element: element.name,
      });
    }
  }
}

function validateExecutableId(
  element: XmlElement,
  seenIds: Set<string>,
  issues: StructureIssue[],
): void {
  const id = getAttribute(element, "id");
  if (id === undefined) {
    return;
  }

  if (seenIds.has(id)) {
    issues.push({
      code: "duplicate-node-id",
      message: `Duplicate executable node id ${id}`,
      location: element.location,
      element: element.name,
    });
    return;
  }

  seenIds.add(id);
}

function validateUnknownOrNested(
  element: XmlElement,
  issues: StructureIssue[],
): void {
  for (const attribute of element.attributes) {
    if (element.name === "workflow") {
      issues.push({
        code: "workflow-attribute",
        message: `workflow does not accept attribute ${attribute.name}`,
        location: attribute.location ?? element.location,
        element: "workflow",
      });
    }
  }

  for (const child of element.children) {
    if (child.type !== "element") {
      continue;
    }
    if (child.name === "workflow") {
      issues.push({
        code: "nested-workflow",
        message: "Nested workflow elements are not allowed",
        location: child.location,
        element: "workflow",
      });
    } else if (
      !CORE_ELEMENTS.has(child.name) &&
      !METADATA_ELEMENTS.has(child.name)
    ) {
      issues.push({
        code: "unknown-element",
        message: `Unknown element ${child.name}`,
        location: child.location,
        element: child.name,
      });
    }
    validateUnknownOrNested(child, issues);
  }
}

function validateMetadataTree(
  element: XmlElement,
  issues: StructureIssue[],
): void {
  if (element.name === COMMENT_ELEMENT) {
    validateComment(element, issues);
    if (isDisabledComment(element)) {
      return;
    }
  }

  for (const child of element.children) {
    if (child.type === "element") {
      validateMetadataTree(child, issues);
    }
  }
}

function validateComment(element: XmlElement, issues: StructureIssue[]): void {
  validateKnownAttributes(element, issues);

  const text = element.attributes.find((attribute) => attribute.name === "text");
  if (text === undefined) {
    issues.push({
      code: "missing-comment-text",
      message: "comment requires a text attribute",
      location: element.location,
      element: "comment",
    });
  } else {
    validateNonBlankAttribute(element, "text", issues);
  }

  validateNonBlankAttribute(element, "type", issues);
  validateCommentDisabled(element, issues);
}

function validateCommentDisabled(
  element: XmlElement,
  issues: StructureIssue[],
): void {
  const attribute = element.attributes.find((item) => item.name === "disabled");
  if (attribute === undefined) {
    return;
  }

  if (attribute.value === "true" || attribute.value === "false") {
    return;
  }

  issues.push({
    code: "invalid-comment-disabled",
    message: 'comment attribute disabled must be "true" or "false"',
    location: attribute.location ?? element.location,
    element: "comment",
  });
}

function validateDocumentMarkup(
  document: XmlDocument,
  issues: StructureIssue[],
): void {
  if (document.doctype !== undefined) {
    issues.push({
      code: "unsupported-doctype",
      message: "Core workflow XML does not support DOCTYPE",
      location: document.doctype.location,
    });
  }

  for (const child of document.children) {
    rejectProcessingInstructions(child, issues);
  }
}

function rejectProcessingInstructions(
  node: XmlChild,
  issues: StructureIssue[],
): void {
  if (node.type === "processing-instruction") {
    issues.push({
      code: "unsupported-processing-instruction",
      message: `Processing instruction ${node.target} is not supported`,
      location: node.location,
    });
    return;
  }

  if (node.type !== "element") {
    return;
  }

  if (isDisabledComment(node)) {
    return;
  }

  for (const child of node.children) {
    rejectProcessingInstructions(child, issues);
  }
}

function validateNonBlankAttribute(
  element: XmlElement,
  name: string,
  issues: StructureIssue[],
): void {
  const attribute = element.attributes.find((item) => item.name === name);
  if (attribute === undefined || !isBlank(attribute.value)) {
    return;
  }

  issues.push({
    code: "empty-attribute-value",
    message: `${element.name} attribute ${name} must not be empty or whitespace`,
    location: attribute.location ?? element.location,
    element: element.name,
  });
}

function hasSourceContent(element: XmlElement): boolean {
  for (const child of element.children) {
    if (
      (child.type === "text" || child.type === "cdata") &&
      !isBlank(child.value)
    ) {
      return true;
    }
  }
  return false;
}

function getAttribute(element: XmlElement, name: string): string | undefined {
  return element.attributes.find((attribute) => attribute.name === name)?.value;
}

function isBlank(value: string): boolean {
  return /^[ \t\n\r]*$/.test(value);
}
