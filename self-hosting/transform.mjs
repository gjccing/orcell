import { transformWorkflowNode } from "../dist/model-transform.js";

export default function transform({ validated, sourcePath }) {
  if (!validated.ok) return validated;
  return { ok: true, model: transformWorkflowNode(validated.document.root, sourcePath) };
}
