import type { WorkflowNode } from "../src/language/model.js";
import {
  generateFunctionModules,
  type ExternalFunctionModule,
  type FunctionModule,
  type FunctionModulePath,
  type FunctionModulePlan,
} from "../src/compiler/steps/function-module-generator.js";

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
        kind: "external",
        src: "./prepare.mjs",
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

if (first !== undefined && first.kind === "external") {
  const external: ExternalFunctionModule = first;
  const src: string = external.src;
  const workflowSourcePath: string = external.sourcePath;
  const path: FunctionModulePath = external.path;
  void path;
  void src;
  void workflowSourcePath;
}

void sourcePath;

// @ts-expect-error generateFunctionModules requires a WorkflowNode
generateFunctionModules({});

// @ts-expect-error external modules require src
const externalWithoutSrc: ExternalFunctionModule = {
  kind: "external",
  path: [0],
  sourcePath: "calculate.xml",
};

void externalWithoutSrc;
