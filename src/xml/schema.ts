import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { XmlDocument, XsdValidator } from "libxml2-wasm";

const SCHEMA_PATH = fileURLToPath(new URL("../../schemas/workflow.xsd", import.meta.url));

/** Well-formed XML that matches `schemas/workflow.xsd`. The caller disposes the document. */
export async function openValidatedDocument(path: string): Promise<XmlDocument> {
  const [xmlSource, schemaSource] = await Promise.all([
    readFile(path),
    readFile(SCHEMA_PATH),
  ]);
  const schemaDocument = XmlDocument.fromBuffer(schemaSource);
  let validator: XsdValidator | undefined;
  let workflowDocument: XmlDocument | undefined;
  try {
    validator = XsdValidator.fromDoc(schemaDocument);
    workflowDocument = XmlDocument.fromBuffer(xmlSource);
    validator.validate(workflowDocument);
    const document = workflowDocument;
    workflowDocument = undefined;
    return document;
  } catch (error) {
    workflowDocument?.dispose();
    throw new Error(`XML/XSD validation failed for '${path}': ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    validator?.dispose();
    schemaDocument.dispose();
  }
}
