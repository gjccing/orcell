// The manifest owns the requirements. Agents supply evidence, never new gates.
export const rubric = {
  scope: 35, correctness: 30, tests: 15, architecture: 15, maintainability: 5,
};

function object(properties) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

function criteria(acceptance, make) {
  return Object.fromEntries(acceptance.map((criterion, i) => [`A${i + 1}`, make(criterion)]));
}

export function planningSchema(schema, acceptance) {
  return object({
    ...schema.properties,
    checklist: { anyOf: [{ type: "null" }, object(criteria(acceptance,
      description => ({ type: "string", description })))] },
  });
}

export function assessmentSchema(schema, acceptance) {
  return object({
    ...schema.properties,
    assessment: object(criteria(acceptance, description => ({
      ...object({
        status: { type: "string", enum: ["met", "unmet", "unclear"] },
        evidence: { type: "string" },
      }), description,
    }))),
    scores: object(Object.fromEntries(Object.entries(rubric).map(([name, maximum]) =>
      [name, { type: "integer", minimum: 0, maximum }]))),
    clarification: { type: ["string", "null"] },
  });
}

const text = value => typeof value === "string" && value.trim() !== "";
const covers = (items, acceptance, valid) => items && Object.keys(items).length === acceptance.length &&
  acceptance.every((_, i) => valid(items[`A${i + 1}`]));

export function validChecklist(output, acceptance) {
  return output.status === "ready" ? covers(output.checklist, acceptance, text) : output.checklist === null;
}

export function qualityScore(output, acceptance) {
  if (!covers(output.assessment, acceptance, item =>
    ["met", "unmet", "unclear"].includes(item?.status) && text(item.evidence))) return null;
  const items = Object.values(output.assessment);
  if (output.verdict === "PASS" && items.some(item => item.status !== "met")) return null;
  if (output.clarification !== null &&
      (output.verdict !== "BLOCKED" || !text(output.clarification))) return null;
  let total = 0;
  for (const [key, limit] of Object.entries(rubric)) {
    const points = output.scores?.[key];
    if (!Number.isInteger(points) || points < 0 || points > limit) return null;
    total += points;
  }
  return total;
}

export function phaseMetrics(records) {
  const sum = key => records.every(record => Number.isFinite(record.usage?.[key]))
    ? records.reduce((total, record) => total + record.usage[key], 0) : null;
  const inputTokens = sum("inputTokens");
  const outputTokens = sum("outputTokens");
  return {
    invocations: records.length,
    repairs: records.filter(record => record.invocationId.startsWith("fix-") &&
      record.structuredOutput?.status === "completed").length,
    inputTokens, outputTokens, cost: sum("cost"),
    totalTokens: sum("totalTokens") ?? (inputTokens === null || outputTokens === null
      ? null : inputTokens + outputTokens),
  };
}
