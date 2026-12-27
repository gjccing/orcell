import type { NodeRegistry } from "../src/runtime/node-registry.js";
import { createNodeRegistry } from "../src/runtime/node-registry.js";
import type { Task } from "../src/runtime/task.js";
import type { TaskRegistry } from "../src/runtime/task-registry.js";
import { createTaskRegistry } from "../src/runtime/task-registry.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../src/runtime/container-instance.js";

const nodes: NodeRegistry = createNodeRegistry();
const tasks: TaskRegistry = createTaskRegistry("owner-1", nodes);
const created: Task = tasks.create("step-1", "explicit");
const found: Task | undefined = tasks.get(created.taskId);
const listed: readonly Task[] = tasks.list();
const unsubscribe: () => void = tasks.subscribe(() => {});

const workflow = createWorkflowInstance("main.xml");
const scope = createScopeInstance(workflow, "process");
const workflowTasks: TaskRegistry = workflow.tasks;
const scopeTasks: TaskRegistry = scope.tasks;

void found;
void listed;
void unsubscribe;
void workflowTasks;
void scopeTasks;

// @ts-expect-error TaskRegistry.list returns a readonly array
tasks.list().push(created);

// @ts-expect-error create requires a TaskMode
tasks.create("step-1", "background");
