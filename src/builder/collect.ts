import type { NodeIdentity, Workflow, WorkflowNode } from "../core/types.js";
import { extractPromptExpressions } from "../runtime/expressions.js";

export interface CollectedCode {
  identity: NodeIdentity;
  name: string;
  source: string;
}

export interface CollectedExpression {
  identity: NodeIdentity;
  role: "input" | "goto" | "exit" | "prompt";
  expression: string;
  index?: number;
}

export interface CollectedBuild {
  code: CollectedCode[];
  expressions: CollectedExpression[];
}

function walk(nodes: readonly WorkflowNode[], code: CollectedCode[], expressions: CollectedExpression[]): void {
  for (const node of nodes) {
    if (node.type === "scope") {
      walk(node.nodes, code, expressions);
      continue;
    }
    if (node.type === "step" && node.executor === "code") {
      code.push({ identity: node.identity, name: node.name, source: node.content });
      continue;
    }
    if (node.type === "step" && node.executor === "llm") {
      extractPromptExpressions(node.content).forEach((expression, index) => {
        expressions.push({ identity: node.identity, role: "prompt", expression, index });
      });
      continue;
    }
    if (node.type === "input") {
      expressions.push({ identity: node.identity, role: "input", expression: node.expression });
      continue;
    }
    if (node.type === "goto") {
      expressions.push({ identity: node.identity, role: "goto", expression: node.condition });
      continue;
    }
    if (node.type === "exit") {
      expressions.push({ identity: node.identity, role: "exit", expression: node.condition });
    }
  }
}

/** Collect compilable cells and expressions from the hierarchical workflow model. */
export function collectBuildUnits(workflow: Workflow): CollectedBuild {
  const code: CollectedCode[] = [];
  const expressions: CollectedExpression[] = [];
  walk(workflow.nodes, code, expressions);
  return { code, expressions };
}

export function nodeKey(identity: NodeIdentity): string {
  return `${identity.path}#${identity.index}`;
}
