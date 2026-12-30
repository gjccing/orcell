import { validateWorkflowStructure } from "../dist/structure-validate.js";

export default function validate({ parsed }) {
  if (!parsed.ok) return parsed;
  const { ok, issues } = validateWorkflowStructure(parsed.document);
  return ok ? parsed : { ok: false, kind: "structure", issues };
}
