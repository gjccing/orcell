import type {
  ContainerLifecycle,
  ContainerRunOptions,
  ContainerStatus,
} from "../src/kernel/container-lifecycle.js";
import { createContainerLifecycle } from "../src/kernel/container-lifecycle.js";
import type { SequentialScheduler } from "../src/kernel/sequential-scheduler.js";
import { createSequentialScheduler } from "../src/kernel/sequential-scheduler.js";
import type { TaskRegistry } from "../src/kernel/task-registry.js";
import { createTaskRegistry } from "../src/kernel/task-registry.js";
import { createContext } from "../src/kernel/context.js";
import { createNodeRegistry } from "../src/kernel/node-registry.js";
import { createResourceRegistry } from "../src/kernel/resource-registry.js";
import type { ResourceRegistry } from "../src/kernel/resource-registry.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../src/kernel/container-instance.js";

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
