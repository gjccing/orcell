import type {
  CommentMetadata,
  DescriptionMetadata,
  MetadataContent,
  MetadataNode,
} from "./core-model.js";
import type {
  SourceLocation,
  XmlAttribute,
  XmlCData,
  XmlChild,
  XmlComment,
  XmlElement,
  XmlProcessingInstruction,
  XmlText,
} from "./xml-parse.js";

export const COMMENT_ELEMENT = "comment";
export const DESCRIPTION_ELEMENT = "description";

export function isCommentElement(child: XmlChild): child is XmlElement {
  return child.type === "element" && child.name === COMMENT_ELEMENT;
}

export function isDisabledComment(element: XmlElement): boolean {
  return isCommentElement(element) && getAttribute(element, "disabled") === "true";
}

export function isDescriptionElement(child: XmlChild): child is XmlElement {
  return child.type === "element" && child.name === DESCRIPTION_ELEMENT;
}

export function expandCommentChildren(
  children: readonly XmlChild[],
): XmlChild[] {
  const expanded: XmlChild[] = [];
  for (const child of children) {
    if (isCommentElement(child)) {
      if (isDisabledComment(child)) {
        continue;
      }
      expanded.push(...expandCommentChildren(child.children));
      continue;
    }
    expanded.push(child);
  }
  return expanded;
}

export function unwrapComments(element: XmlElement): XmlElement {
  const unwrapped: XmlElement = {
    type: "element",
    name: element.name,
    attributes: element.attributes,
    children: expandCommentChildren(element.children).map((child) =>
      child.type === "element" ? unwrapComments(child) : child,
    ),
  };
  assignLocation(unwrapped, element.location);
  return unwrapped;
}

export function collectMetadata(element: XmlElement): MetadataNode[] {
  const metadata: MetadataNode[] = [];
  for (const child of element.children) {
    if (isDescriptionElement(child)) {
      metadata.push(collectDescription(child));
      continue;
    }
    if (isCommentElement(child)) {
      metadata.push(collectComment(child));
    }
  }
  return metadata;
}

export function extractDescriptionText(element: XmlElement): string {
  let text = "";
  for (const child of expandCommentChildren(element.children)) {
    if (child.type === "text" || child.type === "cdata") {
      text += child.value;
    }
  }
  return text;
}

function collectDescription(element: XmlElement): DescriptionMetadata {
  const description: DescriptionMetadata = {
    kind: "description",
    text: extractDescriptionText(element),
  };

  const comments = collectNestedComments(element.children);
  if (comments.length > 0) {
    description.metadata = comments;
  }

  assignLocation(description, element.location);
  return description;
}

function collectComment(element: XmlElement): CommentMetadata {
  const text = getAttribute(element, "text") ?? "";
  const children = collectNestedMetadata(element.children);
  const type = getAttribute(element, "type");

  if (isDisabledComment(element)) {
    const comment: CommentMetadata = {
      kind: "comment",
      text,
      disabled: true,
      children,
      content: cloneXmlChildren(element.children),
    };
    if (type !== undefined) {
      comment.type = type;
    }
    assignLocation(comment, element.location);
    return comment;
  }

  const comment: CommentMetadata = {
    kind: "comment",
    text,
    children,
    content: collectContent(element.children),
  };

  if (type !== undefined) {
    comment.type = type;
  }

  assignLocation(comment, element.location);
  return comment;
}

function collectNestedMetadata(children: readonly XmlChild[]): MetadataNode[] {
  const metadata: MetadataNode[] = [];
  for (const child of children) {
    if (isDescriptionElement(child)) {
      metadata.push(collectDescription(child));
      continue;
    }
    if (isCommentElement(child)) {
      metadata.push(collectComment(child));
    }
  }
  return metadata;
}

function collectNestedComments(
  children: readonly XmlChild[],
): CommentMetadata[] {
  const comments: CommentMetadata[] = [];
  for (const child of children) {
    if (isCommentElement(child)) {
      comments.push(collectComment(child));
    }
  }
  return comments;
}

function collectContent(children: readonly XmlChild[]): MetadataContent[] {
  const content: MetadataContent[] = [];
  for (const child of children) {
    if (child.type === "text") {
      const item: MetadataContent = { kind: "text", value: child.value };
      assignLocation(item, child.location);
      content.push(item);
      continue;
    }
    if (child.type === "cdata") {
      const item: MetadataContent = { kind: "cdata", value: child.value };
      assignLocation(item, child.location);
      content.push(item);
      continue;
    }
    if (child.type === "comment") {
      const item: MetadataContent = { kind: "xml-comment", value: child.value };
      assignLocation(item, child.location);
      content.push(item);
      continue;
    }
    if (child.type === "element") {
      const item: MetadataContent = { kind: "element", name: child.name };
      assignLocation(item, child.location);
      content.push(item);
    }
  }
  return content;
}

function cloneXmlChildren(children: readonly XmlChild[]): XmlChild[] {
  return children.map(cloneXmlChild);
}

function cloneXmlChild(child: XmlChild): XmlChild {
  if (child.type === "element") {
    const element: XmlElement = {
      type: "element",
      name: child.name,
      attributes: child.attributes.map((attribute) => {
        const cloned: XmlAttribute = {
          name: attribute.name,
          value: attribute.value,
        };
        assignLocation(cloned, attribute.location);
        return cloned;
      }),
      children: cloneXmlChildren(child.children),
    };
    assignLocation(element, child.location);
    return element;
  }

  if (child.type === "processing-instruction") {
    const instruction: XmlProcessingInstruction = {
      type: "processing-instruction",
      target: child.target,
      value: child.value,
    };
    assignLocation(instruction, child.location);
    return instruction;
  }

  const cloned: XmlText | XmlCData | XmlComment = {
    type: child.type,
    value: child.value,
  };
  assignLocation(cloned, child.location);
  return cloned;
}

function getAttribute(element: XmlElement, name: string): string | undefined {
  return element.attributes.find((attribute) => attribute.name === name)?.value;
}

function assignLocation(
  node: { location?: SourceLocation },
  location: SourceLocation | undefined,
): void {
  if (location !== undefined) {
    node.location = location;
  }
}
