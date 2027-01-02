import {
  buildWorkflow,
  validateWorkflow,
  runWorkflow,
  startWorkflow,
  type RunHandle,
  type WorkflowStartOptions,
  WorkflowStructureError,
  XmlParseError,
  CancellationError,
  type ExtensionModule,
  type InputValues,
  type WorkflowArtifact,
  type WorkflowEvent,
  type WorkflowRunOptions,
} from "../src/index.js";

const validation: Promise<void> = validateWorkflow("calculate.xml");
void validation;

const pendingBuild: Promise<WorkflowArtifact> = buildWorkflow(
  "calculate.xml",
  "./artifacts",
);
void pendingBuild;

const supplied: InputValues = { number: 4 };
const options: WorkflowRunOptions = {};
const pendingRun: Promise<unknown> = runWorkflow(
  "./artifacts/workflow.gen.mjs",
  supplied,
  options,
);
void pendingRun;

declare const artifact: WorkflowArtifact;
const sourcePath: string = artifact.sourcePath;
const directory: string = artifact.directory;
const entryPath: string = artifact.entryPath;
const entryUrl: string = artifact.entryUrl;
void sourcePath;
void directory;
void entryPath;
void entryUrl;

declare const parseError: XmlParseError;
declare const cancellation: CancellationError;
declare const structureError: WorkflowStructureError;
const parseName: string = parseError.name;
const cancellationReason: unknown = cancellation.reason;
const issues = structureError.issues;
const structureSourcePath: string = structureError.sourcePath;
void parseName;
void cancellationReason;
void issues;
void structureSourcePath;

// @ts-expect-error buildWorkflow requires a source path
buildWorkflow();

// @ts-expect-error buildWorkflow requires an output directory
buildWorkflow("calculate.xml");

// @ts-expect-error runWorkflow requires an entry path
runWorkflow();

// @ts-expect-error WorkflowRunOptions.signal must be an AbortSignal
const invalidOptions: WorkflowRunOptions = { signal: "stop" };
void invalidOptions;

const observed: WorkflowRunOptions = {
  includeValues: true,
  logPath: "workflow.jsonl",
  onEvent(event: WorkflowEvent) {
    if (event.type === "task.started") {
      const id: string = event.taskId;
      void id;
    }
    // @ts-expect-error event metadata is readonly
    event.sequence = 2;
  },
  onLogError(error: unknown) {
    void error;
  },
};
void observed;

const startOptions: WorkflowStartOptions = { logPath: false, historyLimit: 4 };
const handle: RunHandle = startWorkflow("workflow.gen.mjs", {}, startOptions);
const unsubscribe = handle.subscribe(event => {
  if (event.type === "context.node.committed") {
    const id: string = event.nodeId;
    void id;
  }
});
unsubscribe();
const total: number = handle.getRunSnapshot().totals.tasks.failed;
void total;
handle.abort("stop");
// @ts-expect-error a handle's identity cannot be overwritten
handle.runId = "other";

const extension = {
  tags: {
    sample(node, source) {
      const origin: string = source.sourcePath;
      void origin;
      // @ts-expect-error the compiler provides an immutable input tree
      node.children.push({ type: "text", value: "42" });
      return { ...node, name: "output", children: [{ type: "text", value: "42" }] };
    },
  },
  attributes: [{
    tag: "step", name: "replace",
    transform(node, { attribute }) {
      const value: string = attribute.value;
      void value;
      return { node: { ...node, name: "scope" }, remove: ["src"] };
    },
  }],
} satisfies ExtensionModule;
void extension;
