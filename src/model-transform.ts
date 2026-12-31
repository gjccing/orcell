import { isWorkflowReference } from "./core-model.js";
import type {
  ExecutableNode,
  InputDefinition,
  MetadataNode,
  OutputDefinition,
  ScopeNode,
  StepNode,
  StepSource,
  WorkflowNode,
} from "./core-model.js";
import {
  DESCRIPTION_ELEMENT,
  collectMetadata,
  expandCommentChildren,
} from "./metadata.js";
import {
  validateWorkflowStructure,
  type StructureIssue,
} from "./structure-validate.js";
import type {
  SourceLocation,
  XmlDocument,
  XmlElement,
} from "./xml-parse.js";

export type ModelTransformResult =
  | {
      ok: true;
      model: WorkflowNode;
    }
  | {
      ok: false;
      issues: StructureIssue[];
    };

export function transformWorkflow(
  document: XmlDocument,
  sourcePath: string,
): ModelTransformResult {
  const validation = validateWorkflowStructure(document);
  if (!validation.ok) {
    return {
      ok: false,
      issues: validation.issues,
    };
  }

  return {
    ok: true,
    model: transformWorkflowNode(document.root, sourcePath),
  };
}

function transformWorkflowNode(
  element: XmlElement,
  sourcePath: string,
): WorkflowNode {
  const container = transformContainer(element);
  const workflow: WorkflowNode = {
    kind: "workflow",
    sourcePath,
    inputs: container.inputs,
    children: container.children,
    outputs: container.outputs,
  };
  assignLocation(workflow, element.location);
  assignMetadata(workflow, element);
  return workflow;
}

function transformScope(element: XmlElement): ScopeNode {
  const container = transformContainer(element);
  const scope: ScopeNode = {
    kind: "scope",
    inputs: container.inputs,
    children: container.children,
    outputs: container.outputs,
  };

  const id = getAttribute(element, "id");
  if (id !== undefined) {
    scope.id = id;
  }

  assignLocation(scope, element.location);
  assignMetadata(scope, element);
  return scope;
}

function transformStep(element: XmlElement): StepNode {
  const inputs: InputDefinition[] = [];
  for (const child of expandCommentChildren(element.children)) {
    if (child.type === "element" && child.name === "input") {
      inputs.push(transformInput(child));
    }
  }

  const step: StepNode = {
    kind: "step",
    inputs,
    source: transformStepSource(element),
  };

  const id = getAttribute(element, "id");
  if (id !== undefined) {
    step.id = id;
  }

  assignLocation(step, element.location);
  assignMetadata(step, element);
  return step;
}

function transformContainer(element: XmlElement): {
  inputs: InputDefinition[];
  children: ExecutableNode[];
  outputs: OutputDefinition[];
} {
  const inputs: InputDefinition[] = [];
  const children: ExecutableNode[] = [];
  const outputs: OutputDefinition[] = [];

  for (const child of expandCommentChildren(element.children)) {
    if (child.type !== "element") {
      continue;
    }

    if (child.name === DESCRIPTION_ELEMENT) {
      continue;
    }

    if (child.name === "input") {
      inputs.push(transformInput(child));
      continue;
    }

    if (child.name === "output") {
      outputs.push(transformOutput(child));
      continue;
    }

    if (child.name === "step") {
      children.push(transformStep(child));
      continue;
    }

    if (child.name === "scope") {
      children.push(transformScope(child));
    }
  }

  return { inputs, children, outputs };
}

function transformInput(element: XmlElement): InputDefinition {
  const input: InputDefinition = {
    name: getAttribute(element, "name") ?? "",
  };

  const expression = extractDirectSource(element);
  if (!isBlank(expression)) {
    input.expression = expression;
  }

  const schema = getAttribute(element, "schema");
  if (schema !== undefined) input.schema = schema;
  assignLocation(input, element.location);
  assignMetadata(input, element);
  return input;
}

function transformOutput(element: XmlElement): OutputDefinition {
  const output: OutputDefinition = {
    expression: extractDirectSource(element),
  };

  const name = getAttribute(element, "name");
  if (name !== undefined) {
    output.name = name;
  }

  const schema = getAttribute(element, "schema");
  if (schema !== undefined) output.schema = schema;
  assignLocation(output, element.location);
  assignMetadata(output, element);
  return output;
}

function transformStepSource(element: XmlElement): StepSource {
  const src = getAttribute(element, "src")!;
  if (isWorkflowReference(src)) return { kind: "workflow", src };
  const name = getAttribute(element, "export");
  return {
    kind: "external",
    ...(name !== undefined && { export: name }),
    src,
  };
}

function extractDirectSource(element: XmlElement): string {
  let source = "";
  for (const child of expandCommentChildren(element.children)) {
    if (child.type === "text" || child.type === "cdata") {
      source += child.value;
    }
  }
  return source;
}

function getAttribute(element: XmlElement, name: string): string | undefined {
  return element.attributes.find((attribute) => attribute.name === name)?.value;
}

function isBlank(value: string): boolean {
  return /^[ \t\n\r]*$/.test(value);
}

function assignLocation(
  node: { location?: SourceLocation },
  location: SourceLocation | undefined,
): void {
  if (location !== undefined) {
    node.location = location;
  }
}

function assignMetadata(
  node: { metadata?: MetadataNode[] },
  element: XmlElement,
): void {
  const metadata = collectMetadata(element);
  if (metadata.length > 0) {
    node.metadata = metadata;
  }
}
