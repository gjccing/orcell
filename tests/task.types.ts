import type { RegisteredNode } from "../src/runtime/node-registry.js";
import type {
  Task,
  TaskIdentity,
  TaskMode,
  TaskOutcome,
  TaskSnapshot,
  TaskStatus,
} from "../src/runtime/task.js";
import { createTask } from "../src/runtime/task.js";

const node: RegisteredNode = {
  key: "step-1",
  id: "calculate",
  kind: "step",
  execute: async () => 1,
};

const mode: TaskMode = "default";
const task: Task = createTask("owner-1", node, mode);
const snapshot: TaskSnapshot = task.snapshot();
const status: TaskStatus = snapshot.status;
const identity: TaskIdentity = snapshot;
const outcome: Promise<TaskOutcome> = task.waitForOutcome();

void status;
void identity;
void outcome;

task.start();
task.complete(1);
task.fail("nope");

// @ts-expect-error Task.taskId is readonly
task.taskId = "changed";

// @ts-expect-error TaskMode does not include cancelled
const invalidMode: TaskMode = "cancelled";

void invalidMode;
