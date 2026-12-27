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
  | "missing-step-source"
  | "conflicting-step-source";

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

const CONTAINER_CHILDREN = new Set(["input", "scope", "step", "output"]);
const STEP_CHILDREN = new Set(["input"]);

const ALLOWED_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  workflow: new Set(),
  scope: new Set(["id"]),
  step: new Set(["id", "src"]),
  input: new Set(["name"]),
  output: new Set(["name"]),
};

export function validateWorkflowStructure(
  document: XmlDocument,
): StructureValidationResult {
  const issues: StructureIssue[] = [];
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

  validateWorkflow(root, issues);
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
    if (isIgnorableMarkup(child)) {
      continue;
    }

    if (child.type === "cdata" || (child.type === "text" && !isXmlWhitespace(child.value))) {
      issues.push({
        code: "unexpected-text",
        message: `${element.name} cannot contain character data outside input, output, or inline step source`,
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
  validateContainer(element, issues);
}

function validateStep(element: XmlElement, issues: StructureIssue[]): void {
  validateKnownAttributes(element, issues);

  const seenInputNames = new Set<string>();
  let hasInlineSource = false;

  for (const child of element.children) {
    if (isIgnorableMarkup(child)) {
      continue;
    }

    if (child.type === "cdata") {
      if (child.value.length > 0) {
        hasInlineSource = true;
      }
      continue;
    }

    if (child.type === "text") {
      if (!isXmlWhitespace(child.value)) {
        hasInlineSource = true;
      }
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
  const hasSrc = src !== undefined;

  if (hasSrc && hasInlineSource) {
    issues.push({
      code: "conflicting-step-source",
      message: "step cannot have both a src attribute and inline function source",
      location: element.location,
      element: "step",
    });
  } else if (!hasSrc && !hasInlineSource) {
    issues.push({
      code: "missing-step-source",
      message: "step must have either a src attribute or inline function source",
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
  validateExpressionContainer(element, issues);

  if (!hasExpressionSource(element)) {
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
    if (isIgnorableMarkup(child) || child.type === "text" || child.type === "cdata") {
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
    } else if (!CORE_ELEMENTS.has(child.name)) {
      issues.push({
        code: "unknown-element",
        message: `Unknown element ${child.name}`,
        location: child.location,
        element: child.name,
      });
    } else {
      issues.push({
        code: "illegal-child",
        message: `${child.name} is not allowed inside ${element.name}`,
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
    } else if (!CORE_ELEMENTS.has(child.name)) {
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

function hasExpressionSource(element: XmlElement): boolean {
  for (const child of element.children) {
    if (child.type === "cdata" && child.value.length > 0) {
      return true;
    }
    if (child.type === "text" && !isXmlWhitespace(child.value)) {
      return true;
    }
  }
  return false;
}

function getAttribute(element: XmlElement, name: string): string | undefined {
  return element.attributes.find((attribute) => attribute.name === name)?.value;
}

function isIgnorableMarkup(child: XmlChild): boolean {
  return child.type === "comment" || child.type === "processing-instruction";
}

function isXmlWhitespace(value: string): boolean {
  return /^[ \t\n\r]*$/.test(value);
}
