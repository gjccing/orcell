import { TriggerRegistry } from "./registry.js";
import {
  cliTrigger,
  controllableTrigger,
  failingTrigger,
  finiteTrigger,
  immediateTrigger,
  mockTrigger,
} from "./providers.js";

/** Official registry used by CLI validate, build, and run. */
export function createDefaultTriggerRegistry(): TriggerRegistry {
  const registry = new TriggerRegistry();
  registry.register(cliTrigger);
  registry.register(immediateTrigger);
  return registry;
}

/** Test registry. Official CLI and generated programs do not use this copy. */
export function createTestTriggerRegistry(): TriggerRegistry {
  const registry = createDefaultTriggerRegistry();
  registry.register(mockTrigger);
  registry.register(finiteTrigger);
  registry.register(controllableTrigger);
  registry.register(failingTrigger);
  return registry;
}

export function defaultTriggerType(root: boolean): string {
  return root ? "cli" : "immediate";
}
