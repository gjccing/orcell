import type { WorkflowNode } from "../src/core-model.js";
import {
  generateFunctionModules,
  type ExternalFunctionModule,
  type FunctionModule,
  type FunctionModulePath,
  type FunctionModulePlan,
  type InlineFunctionModule,
} from "../src/function-module-generator.js";

const workflow: WorkflowNode = {
  kind: "workflow",
  sourcePath: "calculate.xml",
  inputs: [],
  children: [
    {
      kind: "step",
      id: "prepare",
      inputs: [],
      source: {
        kind: "inline",
        code: "export default function () { return 1; }",
      },
    },
    {
      kind: "step",
      id: "load",
      inputs: [],
      source: {
        kind: "external",
        src: "./load.ts",
      },
    },
  ],
  outputs: [],
};

const plan: FunctionModulePlan = generateFunctionModules(workflow);
const sourcePath: string = plan.sourcePath;
const modules: readonly FunctionModule[] = plan.modules;
const first: FunctionModule | undefined = modules[0];

if (first !== undefined && first.kind === "inline") {
  const inline: InlineFunctionModule = first;
  const filePath: string = inline.filePath;
  const source: string = inline.source;
  const path: FunctionModulePath = inline.path;
  void filePath;
  void source;
  void path;
}

if (first !== undefined && first.kind === "external") {
  const external: ExternalFunctionModule = first;
  const src: string = external.src;
  const workflowSourcePath: string = external.sourcePath;
  void src;
  void workflowSourcePath;
}

void sourcePath;

// @ts-expect-error generateFunctionModules requires a WorkflowNode
generateFunctionModules({});

// @ts-expect-error inline modules require filePath
const inlineWithoutPath: InlineFunctionModule = {
  kind: "inline",
  path: [0],
  source: "export default function () { return 1; }",
};

// @ts-expect-error external modules require src
const externalWithoutSrc: ExternalFunctionModule = {
  kind: "external",
  path: [0],
  sourcePath: "calculate.xml",
};

void inlineWithoutPath;
void externalWithoutSrc;
