import type { Context } from "../src/runtime/context.js";
import { createContext } from "../src/runtime/context.js";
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

const workflow = createWorkflowInstance("main.xml");
const scope = createScopeInstance(workflow, "process");
const workflowScheduler: SequentialScheduler = workflow.scheduler;
const scopeScheduler: SequentialScheduler = scope.scheduler;

void running;
void workflowScheduler;
void scopeScheduler;

// @ts-expect-error SequentialScheduler only exposes run
scheduler.invoke;

// @ts-expect-error SequentialScheduler.run does not accept arguments
scheduler.run("now");

// @ts-expect-error createSequentialScheduler requires Context, NodeRegistry, and TaskRegistry
createSequentialScheduler(context, nodes);
