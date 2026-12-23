import { walkWorkflowContainers, walkWorkflowNodes } from "../core/container.js";
import type { NodeIdentity, Workflow } from "../core/types.js";
import { extractPromptExpressions } from "../runtime/expressions.js";

export interface CollectedCode {
  identity: NodeIdentity;
  name: string;
  source: string;
}

export interface CollectedExpression {
  identity: NodeIdentity;
  role: "input" | "goto" | "exit" | "prompt" | "output";
  expression: string;
  index?: number;
}

export interface CollectedBuild {
  code: CollectedCode[];
  expressions: CollectedExpression[];
}

/** Collect compilable cells and expressions from the hierarchical workflow model. */
export function collectBuildUnits(workflow: Workflow): CollectedBuild {
  const code: CollectedCode[] = [];
  const expressions: CollectedExpression[] = [];
  walkWorkflowNodes(workflow, (node) => {
    if (node.type === "step" && node.executor === "code") {
      code.push({ identity: node.identity, name: node.name, source: node.content });
      return;
    }
    if (node.type === "step" && node.executor === "llm") {
      extractPromptExpressions(node.content).forEach((expression, index) => {
        expressions.push({ identity: node.identity, role: "prompt", expression, index });
      });
      return;
    }
    if (node.type === "input") {
      expressions.push({ identity: node.identity, role: "input", expression: node.expression });
      return;
    }
    if (node.type === "goto") {
      expressions.push({ identity: node.identity, role: "goto", expression: node.condition });
      return;
    }
    if (node.type === "exit") {
      expressions.push({ identity: node.identity, role: "exit", expression: node.condition });
    }
  });
  walkWorkflowContainers(workflow, ({ container }) => {
    if (!container.output) return;
    expressions.push({
      identity: container.output.identity,
      role: "output",
      expression: container.output.expression,
    });
  });
  return { code, expressions };
}

export function nodeKey(identity: NodeIdentity): string {
  return `${identity.path}#${identity.index}`;
}
