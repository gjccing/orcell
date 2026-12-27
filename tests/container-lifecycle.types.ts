import type {
  ContainerLifecycle,
  ContainerRunOptions,
  ContainerStatus,
} from "../src/runtime/container-lifecycle.js";
import { createContainerLifecycle } from "../src/runtime/container-lifecycle.js";
import type { SequentialScheduler } from "../src/runtime/sequential-scheduler.js";
import { createSequentialScheduler } from "../src/runtime/sequential-scheduler.js";
import type { TaskRegistry } from "../src/runtime/task-registry.js";
import { createTaskRegistry } from "../src/runtime/task-registry.js";
import { createContext } from "../src/runtime/context.js";
import { createNodeRegistry } from "../src/runtime/node-registry.js";
import { createResourceRegistry } from "../src/runtime/resource-registry.js";
import type { ResourceRegistry } from "../src/runtime/resource-registry.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../src/runtime/container-instance.js";

const nodes = createNodeRegistry();
const tasks: TaskRegistry = createTaskRegistry("owner-1", nodes);
const scheduler: SequentialScheduler = createSequentialScheduler(
  createContext(),
  nodes,
  tasks,
);
const resources: ResourceRegistry = createResourceRegistry();
const lifecycle: ContainerLifecycle = createContainerLifecycle(
  scheduler,
  tasks,
  resources,
);
const status: ContainerStatus = lifecycle.getStatus();
const options: ContainerRunOptions = {
  initialize: async () => {},
  resolveOutput: async () => 1,
  signal: new AbortController().signal,
};
const running: Promise<unknown> = lifecycle.run(options);
const emptyRun: Promise<unknown> = lifecycle.run();
const cancelled: Promise<void> = lifecycle.cancel("stop");

const workflow = createWorkflowInstance("main.xml");
const scope = createScopeInstance(workflow, "process");
const workflowLifecycle: ContainerLifecycle = workflow.lifecycle;
const scopeLifecycle: ContainerLifecycle = scope.lifecycle;
const closed: void = workflow.scheduler.closeAdmission();

void status;
void running;
void emptyRun;
void cancelled;
void workflowLifecycle;
void scopeLifecycle;
void closed;

const cancelledStatus: ContainerStatus = "cancelled";

// @ts-expect-error ContainerLifecycle does not expose setStatus
lifecycle.setStatus;

// @ts-expect-error createContainerLifecycle requires scheduler, tasks, and resources
createContainerLifecycle(scheduler, tasks);

void cancelledStatus;
