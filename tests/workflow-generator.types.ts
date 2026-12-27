import type { WorkflowNode } from "../src/core-model.js";
import type { FunctionModulePlan } from "../src/function-module-generator.js";
import {
  generateWorkflow,
  type ExternalStepModuleReference,
  type GeneratedWorkflow,
  type WorkflowGeneratorOptions,
} from "../src/workflow-generator.js";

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
  ],
  outputs: [],
};

const options: WorkflowGeneratorOptions = {
  runtimeModuleSpecifier: "./generated-runtime.js",
  resolveExternalStepModule(reference: ExternalStepModuleReference) {
    return new URL(reference.src, "file:///tmp/workflow.xml");
  },
};

const generated: GeneratedWorkflow = generateWorkflow(workflow, options);
const sourcePath: string = generated.sourcePath;
const entrySource: string = generated.entrySource;
const modules: FunctionModulePlan = generated.modules;

void sourcePath;
void entrySource;
void modules;

// @ts-expect-error generateWorkflow requires a WorkflowNode
generateWorkflow({}, options);

// @ts-expect-error generateWorkflow requires generator options
generateWorkflow(workflow);

// @ts-expect-error GeneratedWorkflow requires entrySource
const missingEntry: GeneratedWorkflow = {
  sourcePath: "calculate.xml",
  modules,
};
void missingEntry;
