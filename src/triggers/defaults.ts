import { TriggerRegistry } from "./registry.js";
import {
  cliTrigger,
  controllableTrigger,
  failingTrigger,
  finiteTrigger,
  immediateTrigger,
  mockTrigger,
} from "./providers.js";

/** Runtime registry. Build and validate use a fresh copy so tests do not share mutable state. */
export function createDefaultTriggerRegistry(): TriggerRegistry {
  const registry = new TriggerRegistry();
  registry.register(cliTrigger);
  registry.register(immediateTrigger);
  registry.register(mockTrigger);
  registry.register(finiteTrigger);
  registry.register(controllableTrigger);
  registry.register(failingTrigger);
  return registry;
}

export function defaultTriggerType(root: boolean): string {
  return root ? "cli" : "immediate";
}
