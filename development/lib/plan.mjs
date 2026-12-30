import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MANIFEST_HEADING = "## Manifest";
const JSON_FENCE = "```json";
const FENCE_END = "```";
const PLAN_KEYS = ["planId", "phases"];
const PHASE_KEYS = ["phaseId", "goal", "scope", "constraints", "acceptance"];

export function hashPlanContent(text) {
  if (typeof text !== "string") {
    throw new Error("Plan content must be a string");
  }
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function isSafeIdentifier(value) {
  return (
    typeof value === "string" &&
    IDENTIFIER.test(value) &&
    value !== "." &&
    value !== ".." &&
    !value.includes("..")
  );
}

export async function loadPlan(planPath) {
  const text = await readFile(planPath, "utf8");
  return parsePlan(text);
}

export function parsePlan(text) {
  if (typeof text !== "string") {
    return invalid("invalid_plan");
  }

  const extracted = extractManifest(text);
  if (!extracted.ok) {
    return extracted;
  }

  let manifest;
  try {
    manifest = JSON.parse(extracted.json);
  } catch {
    return invalid("invalid_manifest");
  }

  const checked = validateManifest(manifest);
  if (!checked.ok) {
    return checked;
  }

  return {
    ok: true,
    plan: checked.plan,
    hash: hashPlanContent(text),
    markdown: text,
  };
}

// Only the active manifest entry is materialized. Shared prose is retained
// verbatim (apart from outer whitespace); the original hash still binds all phases.
export function formatPhaseContext(loaded, phaseId) {
  const phase = loaded.plan.phases.find((item) => item.phaseId === phaseId);
  if (!phase) throw new Error("Unknown active phase");
  const manifest = extractManifest(loaded.markdown);
  if (!manifest.ok) throw new Error("Invalid confirmed plan");
  return [
    `Plan ID: ${loaded.plan.planId}`,
    `Plan hash: ${loaded.hash}`,
    `Phase: ${phase.phaseId}`,
    `Goal: ${phase.goal}`,
    `Scope: ${phase.scope}`,
    `Constraints: ${phase.constraints}`,
    "Acceptance:",
    ...phase.acceptance.map((item) => `- ${item}`),
    "----- BEGIN SHARED PLAN NOTES -----",
    manifest.background || "(none)",
    "----- END SHARED PLAN NOTES -----",
  ].join("\n");
}

export function formatDecisionHistory(history) {
  const decisions = history.entries.map((entry) =>
    `- ${entry.decisionId} (${entry.phase ?? "unknown phase"}): ${entry.question} => ${entry.answer}`,
  );
  return ["----- BEGIN OWNER DECISIONS -----", ...(decisions.length ? decisions : ["(none)"]),
    "----- END OWNER DECISIONS -----"].join("\n");
}

function extractManifest(text) {
  const lines = text.split(/\r?\n/);
  const headingIndexes = [];
  for (const [index, line] of lines.entries()) {
    if (line === MANIFEST_HEADING) {
      headingIndexes.push(index);
    }
  }
  if (headingIndexes.length !== 1) {
    return invalid("invalid_manifest");
  }

  let index = headingIndexes[0] + 1;
  while (index < lines.length && lines[index].trim() === "") {
    index += 1;
  }
  if (index >= lines.length || lines[index] !== JSON_FENCE) {
    return invalid("invalid_manifest");
  }

  index += 1;
  const body = [];
  while (index < lines.length && lines[index] !== FENCE_END) {
    body.push(lines[index]);
    index += 1;
  }
  if (index >= lines.length) {
    return invalid("invalid_manifest");
  }

  return {
    ok: true,
    json: body.join("\n"),
    background: [...lines.slice(0, headingIndexes[0]), ...lines.slice(index + 1)].join("\n").trim(),
  };
}

function validateManifest(manifest) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    return invalid("invalid_manifest");
  }
  if (!hasOnlyKeys(manifest, PLAN_KEYS)) {
    return invalid("invalid_manifest");
  }
  if (!isSafeIdentifier(manifest.planId)) {
    return invalid("illegal_identifier");
  }
  if (!Array.isArray(manifest.phases)) {
    return invalid("invalid_manifest");
  }
  if (manifest.phases.length === 0) {
    return invalid("empty_phases");
  }

  const seen = new Set();
  const phases = [];
  for (const phase of manifest.phases) {
    const checked = validatePhase(phase);
    if (!checked.ok) {
      return checked;
    }
    if (seen.has(checked.phase.phaseId)) {
      return invalid("duplicate_phase");
    }
    seen.add(checked.phase.phaseId);
    phases.push(checked.phase);
  }

  return {
    ok: true,
    plan: {
      planId: manifest.planId,
      phases,
    },
  };
}

function validatePhase(phase) {
  if (phase === null || typeof phase !== "object" || Array.isArray(phase)) {
    return invalid("invalid_manifest");
  }
  if (!hasOnlyKeys(phase, PHASE_KEYS)) {
    return invalid("invalid_manifest");
  }
  if (!isSafeIdentifier(phase.phaseId)) {
    return invalid("illegal_identifier");
  }
  if (
    !isNonblank(phase.goal) ||
    !isNonblank(phase.scope) ||
    !isNonblank(phase.constraints) ||
    !Array.isArray(phase.acceptance) ||
    phase.acceptance.length === 0 ||
    !phase.acceptance.every(isNonblank)
  ) {
    return invalid("invalid_manifest");
  }
  return {
    ok: true,
    phase: {
      phaseId: phase.phaseId,
      goal: phase.goal,
      scope: phase.scope,
      constraints: phase.constraints,
      acceptance: [...phase.acceptance],
    },
  };
}

function hasOnlyKeys(value, allowed) {
  const keys = Object.keys(value);
  return keys.length === allowed.length && allowed.every((key) => keys.includes(key));
}

function isNonblank(value) {
  return typeof value === "string" && value.trim() !== "";
}

function invalid(reason) {
  return { ok: false, reason };
}
