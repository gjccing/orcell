import type {
  DescriptionMetadata,
  ExecutableNode,
  InputDefinition,
  OutputDefinition,
  ScopeNode,
  StepNode,
  StepSource,
  WorkflowNode,
} from "../src/core-model.js";

const workflowWithStep: WorkflowNode = {
  kind: "workflow",
  sourcePath: "calculate.xml",
  inputs: [
    {
      name: "number",
      expression: "10",
    },
  ],
  children: [
    {
      kind: "step",
      id: "calculate",
      source: {
        kind: "external",
        src: "./calculate.ts",
      },
      inputs: [
        {
          name: "number",
          expression: "input.number",
        },
      ],
    },
  ],
  outputs: [
    {
      expression: "nodes.calculate",
    },
  ],
};

const workflowWithNestedScope: WorkflowNode = {
  kind: "workflow",
  sourcePath: "nested.xml",
  inputs: [],
  children: [
    {
      kind: "scope",
      id: "outer",
      inputs: [],
      children: [
        {
          kind: "scope",
          inputs: [],
          children: [
            {
              kind: "step",
              inputs: [],
              source: {
                kind: "inline",
                code: "export default function () { return 1; }",
              },
            },
          ],
          outputs: [
            {
              name: "total",
              expression: "nodes.inner",
            },
          ],
        },
      ],
      outputs: [
        {
          expression: "nodes.outer",
        },
      ],
    },
  ],
  outputs: [],
};

const inlineStep: StepNode = {
  kind: "step",
  inputs: [],
  source: {
    kind: "inline",
    code: "export default function (input) { return input; }",
  },
};

const externalStep: StepNode = {
  kind: "step",
  id: "load",
  inputs: [],
  source: {
    kind: "external",
    src: "./load.ts",
  },
};

const anonymousScope: ScopeNode = {
  kind: "scope",
  inputs: [],
  children: [inlineStep, externalStep],
  outputs: [],
};

const callerProvidedInput: InputDefinition = {
  name: "number",
};

const namedOutput: OutputDefinition = {
  name: "total",
  expression: "nodes.calculate",
};

const anonymousOutput: OutputDefinition = {
  expression: "nodes.calculate",
};

const workflowWithId: WorkflowNode = {
  kind: "workflow",
  sourcePath: "invalid.xml",
  inputs: [],
  children: [],
  outputs: [],
  // @ts-expect-error WorkflowNode does not have an id
  id: "main",
};

const stepWithChildren: StepNode = {
  kind: "step",
  inputs: [],
  source: {
    kind: "inline",
    code: "export default function () { return 1; }",
  },
  // @ts-expect-error StepNode does not have children
  children: [],
};

const stepWithOutputs: StepNode = {
  kind: "step",
  inputs: [],
  source: {
    kind: "external",
    src: "./a.ts",
  },
  // @ts-expect-error StepNode does not have outputs
  outputs: [],
};

const scopeWithWorkflow: ScopeNode = {
  kind: "scope",
  inputs: [],
  children: [
    {
      // @ts-expect-error ScopeNode cannot contain WorkflowNode
      kind: "workflow",
      sourcePath: "child.xml",
      inputs: [],
      children: [],
      outputs: [],
    },
  ],
  outputs: [],
};

// @ts-expect-error InputDefinition requires name
const inputWithoutName: InputDefinition = {
  expression: "1",
};

// @ts-expect-error OutputDefinition requires expression
const outputWithoutExpression: OutputDefinition = {
  name: "total",
};

// @ts-expect-error inline StepSource requires code
const inlineWithoutCode: StepSource = {
  kind: "inline",
};

// @ts-expect-error external StepSource requires src
const externalWithoutSrc: StepSource = {
  kind: "external",
};

const descriptionMetadata: DescriptionMetadata = {
  kind: "description",
  text: "note",
};

const executableChildren: ExecutableNode[] = [
  inlineStep,
  anonymousScope,
  // @ts-expect-error InputDefinition is not an ExecutableNode
  callerProvidedInput,
  // @ts-expect-error OutputDefinition is not an ExecutableNode
  anonymousOutput,
  // @ts-expect-error DescriptionMetadata is not an ExecutableNode
  descriptionMetadata,
];

void workflowWithStep;
void workflowWithNestedScope;
void workflowWithId;
void stepWithChildren;
void stepWithOutputs;
void scopeWithWorkflow;
void inputWithoutName;
void outputWithoutExpression;
void inlineWithoutCode;
void externalWithoutSrc;
void namedOutput;
void executableChildren;
void descriptionMetadata;
