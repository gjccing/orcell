import {
  DOMParser,
  onWarningStopParsing,
  type Document,
  type Element,
  type Node,
} from "@xmldom/xmldom";

export type SourceLocation = {
  line: number;
  column: number;
  sourcePath?: string;
};

export type XmlAttribute = {
  name: string;
  value: string;
  location?: SourceLocation;
};

export type XmlText = {
  type: "text";
  value: string;
  location?: SourceLocation;
};

export type XmlCData = {
  type: "cdata";
  value: string;
  location?: SourceLocation;
};

export type XmlComment = {
  type: "comment";
  value: string;
  location?: SourceLocation;
};

export type XmlProcessingInstruction = {
  type: "processing-instruction";
  target: string;
  value: string;
  location?: SourceLocation;
};

export type XmlElement = {
  type: "element";
  name: string;
  attributes: XmlAttribute[];
  children: XmlChild[];
  location?: SourceLocation;
};

export type XmlChild =
  | XmlElement
  | XmlText
  | XmlCData
  | XmlComment
  | XmlProcessingInstruction;

export type XmlDocument = {
  declaration?: {
    value: string;
    location?: SourceLocation;
  };
  doctype?: {
    name: string;
    location?: SourceLocation;
  };
  children: XmlChild[];
  root: XmlElement;
};

export class XmlParseError extends Error {
  readonly location?: SourceLocation;

  constructor(message: string, location?: SourceLocation) {
    super(message);
    this.name = "XmlParseError";
    this.location = location;
  }
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const CDATA_SECTION_NODE = 4;
const PROCESSING_INSTRUCTION_NODE = 7;
const COMMENT_NODE = 8;
const DOCUMENT_TYPE_NODE = 10;

export function parseXml(source: string): XmlDocument {
  const parser = new DOMParser({
    locator: true,
    onError(level) {
      if (level === "warning" || level === "error" || level === "fatalError") {
        onWarningStopParsing();
      }
    },
  });

  let document: Document;
  try {
    document = parser.parseFromString(source, "application/xml");
  } catch (error) {
    throw toParseError(error);
  }

  if (document.documentElement === null) {
    throw new XmlParseError("XML document is missing a root element");
  }

  return convertDocument(document);
}

function convertDocument(document: Document): XmlDocument {
  const result: Omit<XmlDocument, "root"> & { root?: XmlElement } = {
    children: [],
  };

  for (const node of listNodes(document.childNodes)) {
    if (isXmlDeclaration(node)) {
      result.declaration = {
        value: node.nodeValue ?? "",
        location: readLocation(node),
      };
      continue;
    }

    if (node.nodeType === DOCUMENT_TYPE_NODE) {
      result.doctype = {
        name: node.nodeName,
        location: readLocation(node),
      };
      continue;
    }

    const child = convertChild(node);
    if (child === null) {
      continue;
    }

    if (child.type === "cdata") {
      throw new XmlParseError(
        "CDATA is not allowed outside the root element",
        child.location,
      );
    }

    result.children.push(child);
  }

  const root = result.children.find(
    (child): child is XmlElement => child.type === "element",
  );
  if (root === undefined) {
    throw new XmlParseError("XML document is missing a root element");
  }

  return {
    ...result,
    root,
  };
}

function convertElement(element: Element): XmlElement {
  const attributes: XmlAttribute[] = [];
  for (let index = 0; index < element.attributes.length; index += 1) {
    const attribute = element.attributes.item(index);
    if (attribute === null) {
      continue;
    }
    attributes.push({
      name: attribute.name,
      value: attribute.value,
      location: readLocation(attribute),
    });
  }

  const children: XmlChild[] = [];
  for (const node of listNodes(element.childNodes)) {
    const child = convertChild(node);
    if (child !== null) {
      children.push(child);
    }
  }

  return {
    type: "element",
    name: element.tagName,
    attributes,
    children,
    location: readLocation(element),
  };
}

function convertChild(node: Node): XmlChild | null {
  switch (node.nodeType) {
    case ELEMENT_NODE:
      return convertElement(node as Element);
    case TEXT_NODE:
      return {
        type: "text",
        value: node.nodeValue ?? "",
        location: readLocation(node),
      };
    case CDATA_SECTION_NODE:
      return {
        type: "cdata",
        value: node.nodeValue ?? "",
        location: readLocation(node),
      };
    case COMMENT_NODE:
      return {
        type: "comment",
        value: node.nodeValue ?? "",
        location: readLocation(node),
      };
    case PROCESSING_INSTRUCTION_NODE:
      return {
        type: "processing-instruction",
        target: node.nodeName,
        value: node.nodeValue ?? "",
        location: readLocation(node),
      };
    default:
      return null;
  }
}

function isXmlDeclaration(node: Node): boolean {
  return (
    node.nodeType === PROCESSING_INSTRUCTION_NODE && node.nodeName === "xml"
  );
}

function listNodes(nodes: { length: number; item(index: number): Node | null }): Node[] {
  const result: Node[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes.item(index);
    if (node !== null) {
      result.push(node);
    }
  }
  return result;
}

function readLocation(node: {
  lineNumber?: number;
  columnNumber?: number;
}): SourceLocation | undefined {
  if (node.lineNumber === undefined || node.columnNumber === undefined) {
    return undefined;
  }
  return {
    line: node.lineNumber,
    column: node.columnNumber,
  };
}

function toParseError(error: unknown): XmlParseError {
  if (error instanceof XmlParseError) {
    return error;
  }

  const message =
    error instanceof Error ? error.message : "Malformed XML document";
  const locator =
    error !== null && typeof error === "object" && "locator" in error
      ? (error as { locator?: { lineNumber?: number; columnNumber?: number } })
          .locator
      : undefined;

  const location =
    locator?.lineNumber !== undefined && locator?.columnNumber !== undefined
      ? { line: locator.lineNumber, column: locator.columnNumber }
      : undefined;

  return new XmlParseError(message, location);
}
