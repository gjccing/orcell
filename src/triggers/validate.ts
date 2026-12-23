import { walkWorkflowContainers } from "../core/container.js";
import type { Workflow } from "../core/types.js";
import { createDefaultTriggerRegistry } from "./defaults.js";
import type { TriggerRegistry } from "./registry.js";

export function validateWorkflowTriggers(workflow: Workflow, registry: TriggerRegistry = createDefaultTriggerRegistry()): void {
  walkWorkflowContainers(workflow, ({ container }) => {
    registry.validate({ type: container.trigger, config: container.triggerConfig });
  });
}
