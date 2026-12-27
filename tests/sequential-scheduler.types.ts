import type { Context } from "../src/runtime/context.js";
import { createContext } from "../src/runtime/context.js";
import type { InputValues } from "../src/runtime/input-output.js";
import type { NodeRegistry } from "../src/runtime/node-registry.js";
import { createNodeRegistry } from "../src/runtime/node-registry.js";
import type { SequentialScheduler } from "../src/runtime/sequential-scheduler.js";
import { createSequentialScheduler } from "../src/runtime/sequential-scheduler.js";
import type { TaskRegistry } from "../src/runtime/task-registry.js";
import { createTaskRegistry } from "../src/runtime/task-registry.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../src/runtime/container-instance.js";

const context: Context = createContext();
const nodes: NodeRegistry = createNodeRegistry();
const tasks: TaskRegistry = createTaskRegistry("owner-1", nodes);
const scheduler: SequentialScheduler = createSequentialScheduler(
  context,
  nodes,
  tasks,
);
const running: Promise<void> = scheduler.run();
const supplied: InputValues = {};
const taskId: string = scheduler.invoke("prepare", supplied);
const waited: Promise<unknown> = scheduler.wait(taskId);
const cancelled: Promise<void> = scheduler.cancel(taskId);
const cancelledWithReason: Promise<void> = scheduler.cancel(taskId, "stop");
const removed: boolean = scheduler.unschedule("prepare");
const closed: void = scheduler.closeAdmission();

const workflow = createWorkflowInstance("main.xml");
const scope = createScopeInstance(workflow, "process");
const workflowScheduler: SequentialScheduler = workflow.scheduler;
const scopeScheduler: SequentialScheduler = scope.scheduler;

void running;
void waited;
void cancelled;
void cancelledWithReason;
void removed;
void closed;
void workflowScheduler;
void scopeScheduler;

// @ts-expect-error SequentialScheduler.run does not accept arguments
scheduler.run("now");

// @ts-expect-error invoke requires a node id and supplied arguments
scheduler.invoke("prepare");

// @ts-expect-error wait requires a task id
scheduler.wait();

// @ts-expect-error unschedule requires a node id
scheduler.unschedule();

// @ts-expect-error createSequentialScheduler requires Context, NodeRegistry, and TaskRegistry
createSequentialScheduler(context, nodes);
