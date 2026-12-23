import type { EventPublisher } from "../events/publisher.js";
import { CancelledError, TimeoutError, isCancelled, isTimeout } from "./errors.js";
import type { Clock, ClockTimer } from "./clock.js";
import { systemClock } from "./clock.js";
import type { TriggerDeclaration, TriggerEvent, TriggerSubscription } from "../triggers/types.js";
import { cloneTriggerEvent } from "../triggers/types.js";
import type { TriggerRegistry } from "../triggers/registry.js";

export type SchedulerState =
  | "initializing"
  | "waiting"
  | "running"
  | "draining"
  | "completed"
  | "failed"
  | "cancelled";

export interface ContainerSchedule {
  path: string;
  trigger: TriggerDeclaration;
  runs: number | "unlimited";
  lifetime?: number;
  timeout?: number;
  isolated?: boolean;
}

export interface SchedulerActivation {
  path: string;
  schedule: ContainerSchedule;
  state: SchedulerState;
  runsUsed: number;
  instanceIndex: number;
  stopInstances: boolean;
  lifetimeExpired: boolean;
  subscription?: TriggerSubscription;
  currentEvent?: TriggerEvent;
  lastSuccessfulOutput: { present: boolean; value?: unknown };
  lifetimeTimer?: ClockTimer;
  timeoutTimer?: ClockTimer;
  timeoutController?: AbortController;
  startedAt: number;
}

export class ContainerScheduler {
  private readonly activations = new Map<string, SchedulerActivation>();

  constructor(
    private readonly registry: TriggerRegistry,
    private readonly events: EventPublisher,
    private readonly clock: Clock = systemClock,
  ) {}

  get(path: string): SchedulerActivation | undefined {
    return this.activations.get(path);
  }

  async begin(schedule: ContainerSchedule, input: {
    args: readonly string[];
    signal: AbortSignal;
  }): Promise<SchedulerActivation> {
    if (this.activations.has(schedule.path)) {
      throw new Error(`Container '${schedule.path}' already has an activation`);
    }
    const activation: SchedulerActivation = {
      path: schedule.path,
      schedule,
      state: "initializing",
      runsUsed: 0,
      instanceIndex: 0,
      stopInstances: false,
      lifetimeExpired: false,
      lastSuccessfulOutput: { present: false },
      startedAt: this.clock.now(),
    };
    this.activations.set(schedule.path, activation);
    await this.events.publish({
      type: "container-activation-start",
      payload: {
        definitionPath: schedule.path,
        trigger: schedule.trigger.type,
        runs: schedule.runs,
        ...(schedule.lifetime !== undefined ? { lifetime: schedule.lifetime } : {}),
        ...(schedule.timeout !== undefined ? { timeout: schedule.timeout } : {}),
      },
    });
    try {
      if (input.signal.aborted) throw new CancelledError();
      const provider = this.registry.resolve(schedule.trigger.type);
      provider.validateConfig(schedule.trigger.config);
      activation.subscription = await provider.open({
        config: schedule.trigger.config,
        signal: input.signal,
        args: input.args,
        definitionPath: schedule.path,
      });
      await this.events.publish({
        type: "trigger-initialized",
        payload: { definitionPath: schedule.path, trigger: schedule.trigger.type },
      });
      if (schedule.lifetime !== undefined) {
        activation.lifetimeTimer = this.clock.setTimeout(() => {
          void this.expireLifetime(activation);
        }, schedule.lifetime);
      }
      activation.state = "waiting";
      return activation;
    } catch (error) {
      activation.state = isCancelled(error) ? "cancelled" : "failed";
      await this.close(schedule.path);
      throw error;
    }
  }

  async takeInstance(path: string, signal: AbortSignal): Promise<TriggerEvent | undefined> {
    const activation = this.require(path);
    if (activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation)) {
      if (this.runsExhausted(activation)) {
        await this.events.publish({
          type: "container-runs-exhausted",
          payload: { definitionPath: path, runsUsed: activation.runsUsed },
        });
      }
      activation.state = activation.lifetimeExpired ? "draining" : activation.state;
      return undefined;
    }
    if (signal.aborted) throw new CancelledError();
    activation.state = "waiting";
    await this.events.publish({
      type: "trigger-waiting",
      payload: { definitionPath: path, trigger: activation.schedule.trigger.type },
    });
    let event: TriggerEvent | undefined;
    try {
      event = await activation.subscription?.next(signal);
    } catch (error) {
      if (activation.lifetimeExpired && (isCancelled(error) || signal.aborted)) return undefined;
      throw error;
    }
    if (!event) return undefined;
    if (activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation) || signal.aborted) {
      if (signal.aborted && !activation.lifetimeExpired) throw new CancelledError();
      return undefined;
    }
    const cloned = cloneTriggerEvent(event);
    activation.currentEvent = cloned;
    activation.runsUsed += 1;
    activation.instanceIndex += 1;
    activation.state = "running";
    await this.events.publish({
      type: "trigger-event",
      payload: {
        definitionPath: path,
        trigger: cloned.type,
        eventId: cloned.id,
        timestamp: cloned.timestamp,
      },
    });
    this.armInstanceTimeout(activation);
    return cloned;
  }

  requestStop(path: string): void {
    const activation = this.activations.get(path);
    if (!activation) return;
    activation.stopInstances = true;
  }

  instanceSignal(path: string, parent?: AbortSignal): AbortSignal | undefined {
    return this.activations.get(path)?.timeoutController?.signal ?? parent;
  }

  recordSuccess(path: string, value: unknown, present: boolean): void {
    const activation = this.activations.get(path);
    if (!activation || !present) return;
    activation.lastSuccessfulOutput = { present: true, value };
  }

  clearInstanceTimeout(path: string): void {
    const activation = this.activations.get(path);
    if (!activation) return;
    activation.timeoutTimer?.clear();
    activation.timeoutTimer = undefined;
    activation.timeoutController = undefined;
  }

  async finishInstance(path: string, outcome: "succeeded" | "failed" | "cancelled" | "timed-out"): Promise<boolean> {
    const activation = this.require(path);
    this.clearInstanceTimeout(path);
    if (outcome !== "succeeded") {
      activation.state = outcome === "cancelled" ? "cancelled" : "failed";
      activation.stopInstances = true;
      return false;
    }
    if (activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation)) {
      if (activation.lifetimeExpired) activation.state = "draining";
      return false;
    }
    activation.state = "waiting";
    return true;
  }

  async close(path: string): Promise<SchedulerActivation | undefined> {
    const activation = this.activations.get(path);
    if (!activation) return undefined;
    activation.lifetimeTimer?.clear();
    this.clearInstanceTimeout(path);
    if (activation.subscription) {
      await activation.subscription.stop();
      await activation.subscription.dispose();
      await this.events.publish({
        type: "trigger-end",
        payload: { definitionPath: path, trigger: activation.schedule.trigger.type },
      });
      activation.subscription = undefined;
    }
    if (activation.state === "running" || activation.state === "waiting" || activation.state === "draining" || activation.state === "initializing") {
      activation.state = activation.lifetimeExpired ? "completed" : activation.state === "draining" ? "completed" : "completed";
    }
    this.activations.delete(path);
    await this.events.publish({
      type: "container-activation-end",
      payload: {
        definitionPath: path,
        runsUsed: activation.runsUsed,
        state: activation.state,
        ...(activation.lifetimeExpired ? { reason: "lifetime" } : {}),
      },
    });
    return activation;
  }

  async closeAll(): Promise<void> {
    for (const path of [...this.activations.keys()].reverse()) {
      await this.close(path);
    }
  }

  private require(path: string): SchedulerActivation {
    const activation = this.activations.get(path);
    if (!activation) throw new Error(`Container '${path}' has no activation`);
    return activation;
  }

  private runsExhausted(activation: SchedulerActivation): boolean {
    return activation.schedule.runs !== "unlimited" && activation.runsUsed >= activation.schedule.runs;
  }

  private armInstanceTimeout(activation: SchedulerActivation): void {
    this.clearInstanceTimeout(activation.path);
    if (activation.schedule.timeout === undefined) return;
    const controller = new AbortController();
    activation.timeoutController = controller;
    activation.timeoutTimer = this.clock.setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(new TimeoutError(`Container '${activation.path}' timed out after ${activation.schedule.timeout}ms`));
      }
    }, activation.schedule.timeout);
  }

  private async expireLifetime(activation: SchedulerActivation): Promise<void> {
    if (activation.lifetimeExpired) return;
    activation.lifetimeExpired = true;
    activation.stopInstances = true;
    if (activation.state === "waiting") activation.state = "draining";
    await activation.subscription?.stop();
    await this.events.publish({
      type: "container-lifetime-expired",
      payload: { definitionPath: activation.path },
    });
    await this.events.publish({
      type: "container-draining",
      payload: { definitionPath: activation.path, reason: "lifetime" },
    });
  }
}

export { isTimeout };
