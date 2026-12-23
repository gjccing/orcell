import { CancelledError } from "../runtime/errors.js";
import type { EventPublisher } from "../events/publisher.js";
import type { TriggerDeclaration, TriggerEvent, TriggerSubscription } from "./types.js";
import { cloneTriggerEvent } from "./types.js";
import type { TriggerRegistry } from "./registry.js";

export interface TriggerActivation {
  path: string;
  declaration: TriggerDeclaration;
  subscription: TriggerSubscription;
  event: TriggerEvent;
}

/** Open one provider, wait for the first event, and keep the subscription for cleanup. */
export async function activateTrigger(input: {
  registry: TriggerRegistry;
  declaration: TriggerDeclaration;
  path: string;
  args: readonly string[];
  signal: AbortSignal;
  events: EventPublisher;
}): Promise<TriggerActivation> {
  if (input.signal.aborted) throw new CancelledError();
  const provider = input.registry.resolve(input.declaration.type);
  provider.validateConfig(input.declaration.config);
  const subscription = await provider.open({
    config: input.declaration.config,
    signal: input.signal,
    args: input.args,
    definitionPath: input.path,
  });
  await input.events.publish({
    type: "trigger-initialized",
    payload: { definitionPath: input.path, trigger: input.declaration.type },
  });
  try {
    await input.events.publish({
      type: "trigger-waiting",
      payload: { definitionPath: input.path, trigger: input.declaration.type },
    });
    const event = await subscription.next(input.signal);
    if (!event) throw new Error(`Trigger '${input.declaration.type}' completed without an event`);
    const cloned = cloneTriggerEvent(event);
    await input.events.publish({
      type: "trigger-event",
      payload: {
        definitionPath: input.path,
        trigger: cloned.type,
        eventId: cloned.id,
        timestamp: cloned.timestamp,
      },
    });
    return {
      path: input.path,
      declaration: input.declaration,
      subscription,
      event: cloned,
    };
  } catch (error) {
    try {
      await subscription.stop();
    } catch {
      /* Dispose still runs after a stop failure. */
    }
    await subscription.dispose();
    throw error;
  }
}

export async function releaseTrigger(activation: TriggerActivation | undefined): Promise<void> {
  if (!activation) return;
  let stopError: unknown;
  try {
    await activation.subscription.stop();
  } catch (error) {
    stopError = error;
  }
  await activation.subscription.dispose();
  if (stopError) throw stopError;
}
