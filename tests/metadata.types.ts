import type {
  CommentMetadata,
  DescriptionMetadata,
  DisabledCommentMetadata,
  EnabledCommentMetadata,
  ExecutableNode,
  InputDefinition,
  MetadataNode,
  OutputDefinition,
  ScopeNode,
  StepNode,
  WorkflowNode,
} from "../src/language/model.js";
import type { XmlChild } from "../src/language/xml.js";

const description: DescriptionMetadata = {
  kind: "description",
  text: "workflow note",
};

const comment: EnabledCommentMetadata = {
  kind: "comment",
  text: "avoid double charge",
  type: "intent",
  children: [description],
  content: [{ kind: "element", name: "step" }],
};

const emptyComment: EnabledCommentMetadata = {
  kind: "comment",
  text: "todo",
  children: [],
  content: [],
};

const disabledContent: XmlChild[] = [
  {
    type: "element",
    name: "step",
    attributes: [{ name: "id", value: "hidden" }],
    children: [{ type: "cdata", value: "export default function () { return 1; }" }],
  },
];

const disabledComment: DisabledCommentMetadata = {
  kind: "comment",
  text: "parked",
  disabled: true,
  children: [],
  content: disabledContent,
};

const disabledAsComment: CommentMetadata = disabledComment;

const disabledSummaryContent = { kind: "element" as const, name: "step" };
const disabledWithSummaryContent: DisabledCommentMetadata["content"] = [
  // @ts-expect-error Disabled Content must keep the XML model, not MetadataContent
  disabledSummaryContent,
];

const workflowWithMetadata: WorkflowNode = {
  kind: "workflow",
  sourcePath: "meta.xml",
  inputs: [],
  children: [],
  outputs: [],
  metadata: [description, comment],
};

const workflowWithoutMetadata: WorkflowNode = {
  kind: "workflow",
  sourcePath: "plain.xml",
  inputs: [],
  children: [],
  outputs: [],
};

const inputWithMetadata: InputDefinition = {
  name: "price",
  expression: "input.price * 0.9",
  metadata: [comment],
};

const outputWithMetadata: OutputDefinition = {
  expression: "nodes.calc",
  metadata: [emptyComment],
};

const stepWithMetadata: StepNode = {
  kind: "step",
  inputs: [inputWithMetadata],
  source: { kind: "external", src: "./calc.ts" },
  metadata: [comment],
};

const scopeWithMetadata: ScopeNode = {
  kind: "scope",
  inputs: [],
  children: [stepWithMetadata],
  outputs: [outputWithMetadata],
  metadata: [description],
};

const executableChildren: ExecutableNode[] = [
  stepWithMetadata,
  scopeWithMetadata,
  // @ts-expect-error DescriptionMetadata is not an ExecutableNode
  description,
  // @ts-expect-error CommentMetadata is not an ExecutableNode
  comment,
  // @ts-expect-error MetadataNode is not an ExecutableNode
  description as MetadataNode,
];

// @ts-expect-error CommentMetadata requires text
const commentWithoutText: CommentMetadata = {
  kind: "comment",
  children: [],
  content: [],
};

// @ts-expect-error DescriptionMetadata is not a StepNode
const descriptionAsStep: StepNode = description;

void workflowWithMetadata;
void workflowWithoutMetadata;
void executableChildren;
void commentWithoutText;
void descriptionAsStep;
void disabledComment;
void disabledAsComment;
void disabledWithSummaryContent;
