import { CancelledError } from "../runtime/errors.js";
import type { TriggerOpenInput, TriggerProvider, TriggerSubscription } from "./types.js";
import { isPlainObject } from "./types.js";
import { BaseTriggerSubscription, newTriggerEvent, throwIfAborted, waitForPayload } from "./subscription.js";

function rejectUnknown(config: Record<string, unknown>, allowed: readonly string[], type: string): void {
  for (const key of Object.keys(config)) {
    if (!allowed.includes(key)) throw new Error(`Trigger '${type}' does not support config field '${key}'`);
  }
}

class QueueSubscription extends BaseTriggerSubscription {
  constructor(
    ownerSignal: AbortSignal,
    private readonly events: unknown[],
    private readonly type: string,
  ) {
    super(ownerSignal);
  }

  protected async pull(): Promise<ReturnType<typeof newTriggerEvent> | undefined> {
    if (this.events.length === 0) return undefined;
    return this.clone(newTriggerEvent(this.type, this.events.shift()));
  }
}

class OnceSubscription extends BaseTriggerSubscription {
  private emitted = false;

  constructor(
    ownerSignal: AbortSignal,
    private readonly type: string,
    private readonly payload: unknown,
  ) {
    super(ownerSignal);
  }

  protected async pull(): Promise<ReturnType<typeof newTriggerEvent> | undefined> {
    if (this.emitted) return undefined;
    this.emitted = true;
    return this.clone(newTriggerEvent(this.type, this.payload));
  }
}

class RepeatSubscription extends BaseTriggerSubscription {
  constructor(
    ownerSignal: AbortSignal,
    private readonly type: string,
    private readonly payload: unknown,
  ) {
    super(ownerSignal);
  }

  protected async pull(): Promise<ReturnType<typeof newTriggerEvent> | undefined> {
    if (!this.accepting) return undefined;
    return this.clone(newTriggerEvent(this.type, this.payload));
  }
}

class WaitingSubscription extends BaseTriggerSubscription {
  private readonly queue: unknown[] = [];
  private waiter: ((value: unknown | undefined) => void) | undefined;
  private finished = false;

  constructor(ownerSignal: AbortSignal, private readonly type: string) {
    super(ownerSignal);
  }

  push(payload: unknown): void {
    if (!this.accepting) return;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(payload);
      return;
    }
    this.queue.push(payload);
  }

  complete(): void {
    this.finished = true;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(undefined);
    }
  }

  protected async pull(signal: AbortSignal | undefined): Promise<ReturnType<typeof newTriggerEvent> | undefined> {
    if (this.queue.length > 0) return this.clone(newTriggerEvent(this.type, this.queue.shift()));
    if (this.finished || !this.accepting) return undefined;
    const payload = await waitForPayload(
      signal,
      (resolve) => {
        this.waiter = resolve;
      },
      () => {
        this.waiter = undefined;
      },
    );
    throwIfAborted(signal);
    if (payload === undefined) return undefined;
    return this.clone(newTriggerEvent(this.type, payload));
  }

  protected override async onStop(): Promise<void> {
    this.complete();
  }
}

class FailingSubscription extends BaseTriggerSubscription {
  constructor(ownerSignal: AbortSignal) {
    super(ownerSignal);
  }

  protected async pull(): Promise<never> {
    throw new Error("Trigger provider failed while waiting");
  }
}

export const cliTrigger: TriggerProvider = {
  type: "cli",
  continuous: false,
  validateConfig(config) {
    rejectUnknown(config, [], "cli");
  },
  async open(input: TriggerOpenInput): Promise<TriggerSubscription> {
    throwIfAborted(input.signal);
    return new RepeatSubscription(input.signal, "cli", { args: [...input.args] });
  },
};

export const immediateTrigger: TriggerProvider = {
  type: "immediate",
  continuous: false,
  validateConfig(config) {
    rejectUnknown(config, [], "immediate");
  },
  async open(input: TriggerOpenInput): Promise<TriggerSubscription> {
    throwIfAborted(input.signal);
    return new RepeatSubscription(input.signal, "immediate", { path: input.definitionPath });
  },
};

export const mockTrigger: TriggerProvider = {
  type: "mock",
  continuous: false,
  validateConfig(config) {
    rejectUnknown(config, ["payload"], "mock");
  },
  async open(input: TriggerOpenInput): Promise<TriggerSubscription> {
    throwIfAborted(input.signal);
    return new OnceSubscription(input.signal, "mock", input.config.payload ?? null);
  },
};

export const finiteTrigger: TriggerProvider = {
  type: "finite",
  continuous: false,
  validateConfig(config) {
    rejectUnknown(config, ["events"], "finite");
    if (!Array.isArray(config.events)) throw new Error("Trigger 'finite' config.events must be an array");
  },
  async open(input: TriggerOpenInput): Promise<TriggerSubscription> {
    throwIfAborted(input.signal);
    return new QueueSubscription(input.signal, [...(input.config.events as unknown[])], "finite");
  },
};

export interface ControllableSubscription extends TriggerSubscription {
  push(payload: unknown): void;
  complete(): void;
}

export const controllableTrigger: TriggerProvider = {
  type: "controllable",
  continuous: true,
  validateConfig(config) {
    rejectUnknown(config, [], "controllable");
  },
  async open(input: TriggerOpenInput): Promise<ControllableSubscription> {
    throwIfAborted(input.signal);
    return new WaitingSubscription(input.signal, "controllable");
  },
};

export const failingTrigger: TriggerProvider = {
  type: "failing",
  continuous: false,
  validateConfig(config) {
    rejectUnknown(config, ["when"], "failing");
    if (config.when !== undefined && config.when !== "init" && config.when !== "next") {
      throw new Error("Trigger 'failing' config.when must be 'init' or 'next'");
    }
  },
  async open(input: TriggerOpenInput): Promise<TriggerSubscription> {
    if ((input.config.when ?? "init") === "init") throw new Error("Trigger provider failed during initialization");
    throwIfAborted(input.signal);
    return new FailingSubscription(input.signal);
  },
};

export function assertJsonConfig(config: unknown, type: string): asserts config is Record<string, unknown> {
  if (!isPlainObject(config)) throw new Error(`Trigger '${type}' config must be a JSON object`);
}

export { CancelledError };
