import { parseXml, XmlParseError } from "../dist/xml-parse.js";

export default function parse({ xml }) {
  try {
    return { ok: true, document: parseXml(xml) };
  } catch (error) {
    if (!(error instanceof XmlParseError)) throw error;
    return { ok: false, kind: "xml", message: error.message, location: error.location };
  }
}
