import type { EventPublisher } from "../events/publisher.js";
import { CancelledError, TimeoutError, isCancelled, isTimeout } from "./errors.js";
import type { Clock, ClockTimer } from "./clock.js";
import { systemClock } from "./clock.js";
import type { TriggerDeclaration, TriggerEvent, TriggerSubscription } from "../triggers/types.js";
import { cloneTriggerEvent } from "../triggers/types.js";
import type { TriggerRegistry } from "../triggers/registry.js";
import { combineSignals } from "../triggers/subscription.js";
import type { ExecutionOutcome } from "./lifecycle-state.js";
import { ResourceBag, type CleanupResult } from "./resources.js";

export type SchedulerState =
  | "initializing"
  | "waiting"
  | "running"
  | "draining"
  | "completed"
  | "failed"
  | "cancelled";

export type CompletionReason =
  | "natural"
  | "runs-exhausted"
  | "lifetime"
  | "exit-scope"
  | "exit-all"
  | "goto"
  | "provider-init"
  | "provider-next"
  | "input"
  | "body"
  | "output"
  | "timeout"
  | "cancelled"
  | "cleanup";

export interface ContainerSchedule {
  path: string;
  trigger: TriggerDeclaration;
  runs: number | "unlimited";
  lifetime?: number;
  timeout?: number;
  isolated?: boolean;
  executionId?: string;
}

export interface InstanceLease {
  index: number;
  event: TriggerEvent;
  instanceId?: string;
  timeoutTimer?: ClockTimer;
  timeoutController?: AbortController;
  timeoutUnlink?: () => void;
}

export interface SchedulerActivation {
  path: string;
  executionId: string;
  schedule: ContainerSchedule;
  state: SchedulerState;
  outcome?: ExecutionOutcome;
  reason?: CompletionReason;
  runsUsed: number;
  instanceIndex: number;
  stopInstances: boolean;
  lifetimeExpired: boolean;
  lifetimePublished: boolean;
  runsExhaustedPublished: boolean;
  terminalPublished: boolean;
  subscription?: TriggerSubscription;
  lastSuccessfulOutput: { present: boolean; value?: unknown };
  lifetimeTimer?: ClockTimer;
  lifetimeDeadline?: number;
  lifetimeStop: AbortController;
  currentInstance?: InstanceLease;
  pendingEvent?: TriggerEvent;
  startedAt: number;
  resources: ResourceBag;
  closing?: Promise<SchedulerActivation>;
  lifetimeTask?: Promise<void>;
  cleanup?: CleanupResult;
}

export class ContainerScheduler {
  private readonly activations = new Map<string, SchedulerActivation>();
  private readonly retained = new Map<string, SchedulerActivation>();

  constructor(
    private readonly registry: TriggerRegistry,
    private readonly events: EventPublisher,
    private readonly clock: Clock = systemClock,
  ) {}

  get(path: string): SchedulerActivation | undefined {
    return this.activations.get(path) ?? this.retained.get(path);
  }

  activationCount(): number {
    return this.activations.size;
  }

  activeSubscriptionCount(): number {
    let count = 0;
    for (const activation of this.activations.values()) {
      if (activation.subscription) count += 1;
    }
    return count;
  }

  activeTimerCount(): number {
    let count = 0;
    for (const activation of this.activations.values()) {
      if (activation.lifetimeTimer) count += 1;
      if (activation.currentInstance?.timeoutTimer) count += 1;
    }
    return count;
  }

  async begin(schedule: ContainerSchedule, input: {
    args: readonly string[];
    signal: AbortSignal;
  }): Promise<SchedulerActivation> {
    if (this.activations.has(schedule.path)) {
      throw new Error(`Container '${schedule.path}' already has an activation`);
    }
    const startedAt = this.clock.now();
    const activation: SchedulerActivation = {
      path: schedule.path,
      executionId: schedule.executionId ?? schedule.path,
      schedule,
      state: "initializing",
      runsUsed: 0,
      instanceIndex: 0,
      stopInstances: false,
      lifetimeExpired: false,
      lifetimePublished: false,
      runsExhaustedPublished: false,
      terminalPublished: false,
      lastSuccessfulOutput: { present: false },
      lifetimeStop: new AbortController(),
      startedAt,
      resources: new ResourceBag(),
      ...(schedule.lifetime !== undefined ? { lifetimeDeadline: startedAt + schedule.lifetime } : {}),
    };
    this.activations.set(schedule.path, activation);
    this.armLifetime(activation);
    await this.events.publish({
      type: "container-activation-start",
      payload: this.activationPayload(activation, {
        trigger: schedule.trigger.type,
        runs: schedule.runs,
        ...(schedule.lifetime !== undefined ? { lifetime: schedule.lifetime } : {}),
        ...(schedule.timeout !== undefined ? { timeout: schedule.timeout } : {}),
      }),
    });
    try {
      if (input.signal.aborted) throw new CancelledError();
      this.throwIfDeadlinePassed(activation);
      const provider = this.registry.resolve(schedule.trigger.type);
      provider.validateConfig(schedule.trigger.config);
      const openSignal = combineSignals([input.signal, activation.lifetimeStop.signal]) ?? input.signal;
      const subscription = await provider.open({
        config: schedule.trigger.config,
        signal: openSignal,
        args: input.args,
        definitionPath: schedule.path,
      });
      if (activation.lifetimeExpired || this.deadlinePassed(activation) || activation.closing) {
        await this.disposeLateSubscription(activation, subscription);
        if (input.signal.aborted) throw new CancelledError();
        this.markDraining(activation);
        return activation;
      }
      activation.subscription = subscription;
      activation.resources.own({
        name: `trigger-subscription:${schedule.path}`,
        close: async () => {
          await this.closeSubscription(activation);
        },
      });
      await this.events.publish({
        type: "trigger-initialized",
        payload: this.activationPayload(activation, { trigger: schedule.trigger.type }),
      });
      if (input.signal.aborted) throw new CancelledError();
      if (activation.lifetimeExpired || this.deadlinePassed(activation)) {
        await this.expireLifetime(activation);
        this.markDraining(activation);
        return activation;
      }
      activation.state = "waiting";
      return activation;
    } catch (error) {
      const lifetimeOnly = (activation.lifetimeExpired || this.deadlinePassed(activation)) && !input.signal.aborted
        && (isCancelled(error) || this.isLifetimeAbort(error, activation));
      if (lifetimeOnly) {
        await this.expireLifetime(activation);
        this.markDraining(activation);
        return activation;
      }
      this.recordOutcome(
        schedule.path,
        isCancelled(error) ? "cancelled" : "failed",
        isCancelled(error) ? "cancelled" : "provider-init",
      );
      await this.close(schedule.path);
      throw error;
    }
  }

  async takeInstance(path: string, signal: AbortSignal): Promise<TriggerEvent | undefined> {
    const activation = this.require(path);
    await this.observeDeadline(activation);
    if (signal.aborted) throw new CancelledError();
    if (activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation)) {
      if (activation.lifetimeExpired) this.markDraining(activation);
      return undefined;
    }
    activation.state = "waiting";
    await this.events.publish({
      type: "trigger-waiting",
      payload: this.activationPayload(activation, { trigger: activation.schedule.trigger.type }),
    });
    const waitSignal = combineSignals([signal, activation.lifetimeStop.signal]);
    let event: TriggerEvent | undefined;
    try {
      event = await activation.subscription?.next(waitSignal);
    } catch (error) {
      if (signal.aborted) throw isCancelled(error) || !(error instanceof Error) ? new CancelledError() : error;
      if (activation.lifetimeExpired || this.deadlinePassed(activation)) {
        await this.expireLifetime(activation);
        this.markDraining(activation);
        return undefined;
      }
      this.recordOutcome(path, isTimeout(error) ? "timed-out" : isCancelled(error) ? "cancelled" : "failed", isTimeout(error) ? "timeout" : isCancelled(error) ? "cancelled" : "provider-next");
      throw error;
    }
    if (signal.aborted) {
      if (event) activation.pendingEvent = cloneTriggerEvent(event);
      throw new CancelledError();
    }
    await this.observeDeadline(activation);
    if (!event) return undefined;
    if (activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation)) {
      activation.pendingEvent = cloneTriggerEvent(event);
      if (activation.lifetimeExpired) this.markDraining(activation);
      return undefined;
    }
    const cloned = cloneTriggerEvent(event);
    activation.pendingEvent = undefined;
    activation.currentInstance = {
      index: activation.instanceIndex + 1,
      event: cloned,
    };
    activation.runsUsed += 1;
    activation.instanceIndex += 1;
    activation.state = "running";
    await this.events.publish({
      type: "trigger-event",
      payload: this.activationPayload(activation, {
        trigger: cloned.type,
        eventId: cloned.id,
        timestamp: cloned.timestamp,
        instanceIndex: activation.instanceIndex,
        runsUsed: activation.runsUsed,
      }),
    });
    this.armInstanceTimeout(activation);
    return cloned;
  }

  bindInstance(path: string, instanceId: string): void {
    const activation = this.activations.get(path);
    if (!activation?.currentInstance) return;
    activation.currentInstance.instanceId = instanceId;
  }

  requestStop(path: string, reason: CompletionReason = "exit-scope"): void {
    const activation = this.activations.get(path);
    if (!activation) return;
    activation.stopInstances = true;
    if (!activation.reason) activation.reason = reason;
  }

  instanceSignal(path: string, parent?: AbortSignal): AbortSignal | undefined {
    return this.activations.get(path)?.currentInstance?.timeoutController?.signal ?? parent;
  }

  recordSuccess(path: string, value: unknown, present: boolean): void {
    const activation = this.activations.get(path);
    if (!activation || !present) return;
    activation.lastSuccessfulOutput = { present: true, value };
  }

  recordOutcome(path: string, outcome: ExecutionOutcome, reason: CompletionReason): void {
    const activation = this.activations.get(path);
    if (!activation) return;
    if (activation.outcome === "failed" || activation.outcome === "timed-out") return;
    if (activation.outcome === "cancelled" && outcome !== "failed" && outcome !== "timed-out") return;
    activation.outcome = outcome;
    activation.reason = reason;
    if (outcome === "cancelled") activation.state = "cancelled";
    else if (outcome === "failed" || outcome === "timed-out") activation.state = "failed";
    if (outcome !== "succeeded") activation.stopInstances = true;
  }

  clearInstanceTimeout(path: string): void {
    const activation = this.activations.get(path) ?? this.retained.get(path);
    const lease = activation?.currentInstance;
    if (!lease) return;
    lease.timeoutTimer?.clear();
    lease.timeoutTimer = undefined;
    lease.timeoutUnlink?.();
    lease.timeoutUnlink = undefined;
    lease.timeoutController = undefined;
  }

  ownInstanceTimeout(path: string, instance: { own(resource: { name: string; close(): void }): void; cancel(reason?: unknown): void }): void {
    const activation = this.activations.get(path);
    const timeout = activation?.currentInstance?.timeoutController?.signal;
    if (!activation?.currentInstance || !timeout) return;
    const onTimeout = () => instance.cancel(timeout.reason);
    if (timeout.aborted) onTimeout();
    else timeout.addEventListener("abort", onTimeout);
    activation.currentInstance.timeoutUnlink = () => timeout.removeEventListener("abort", onTimeout);
    instance.own({
      name: `instance-timeout:${path}`,
      close: () => {
        timeout.removeEventListener("abort", onTimeout);
        if (activation.currentInstance) activation.currentInstance.timeoutUnlink = undefined;
      },
    });
  }

  async finishInstance(path: string, outcome: ExecutionOutcome, reason?: CompletionReason): Promise<boolean> {
    const activation = this.require(path);
    this.clearInstanceTimeout(path);
    activation.currentInstance = undefined;
    activation.pendingEvent = undefined;
    if (outcome !== "succeeded") {
      this.recordOutcome(path, outcome, reason ?? (outcome === "cancelled" ? "cancelled" : outcome === "timed-out" ? "timeout" : "body"));
      return false;
    }
    await this.observeDeadline(activation);
    if (this.runsExhausted(activation)) {
      await this.publishRunsExhausted(activation);
    }
    if (activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation)) {
      if (activation.lifetimeExpired) this.markDraining(activation);
      if (!activation.outcome) {
        activation.outcome = "succeeded";
        activation.reason = activation.lifetimeExpired
          ? "lifetime"
          : this.runsExhausted(activation)
            ? "runs-exhausted"
            : activation.reason ?? "exit-scope";
      }
      return false;
    }
    activation.state = "waiting";
    return true;
  }

  async close(path: string, fallback?: { outcome: ExecutionOutcome; reason: CompletionReason }): Promise<SchedulerActivation | undefined> {
    const activation = this.activations.get(path) ?? this.retained.get(path);
    if (!activation) return undefined;
    if (activation.closing) return activation.closing;
    activation.closing = this.closeOnce(activation, fallback);
    return activation.closing;
  }

  async closeAll(fallback?: { outcome: ExecutionOutcome; reason: CompletionReason }): Promise<CleanupResult> {
    const failures: CleanupResult["failures"] = [];
    for (const path of [...this.activations.keys()].reverse()) {
      try {
        const closed = await this.close(path, fallback);
        if (closed?.cleanup) failures.push(...closed.cleanup.failures);
      } catch (error) {
        failures.push({
          name: `scheduler:${path}`,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { failures };
  }

  private async closeOnce(
    activation: SchedulerActivation,
    fallback?: { outcome: ExecutionOutcome; reason: CompletionReason },
  ): Promise<SchedulerActivation> {
    if (activation.lifetimeTask) {
      try {
        await activation.lifetimeTask;
      } catch {
        /* Lifetime cleanup failures are recorded on the activation. */
      }
    }
    activation.lifetimeTimer?.clear();
    activation.lifetimeTimer = undefined;
    this.clearInstanceTimeout(activation.path);
    this.finalizeOutcome(activation, fallback);
    const cleanup = await activation.resources.close();
    activation.cleanup = cleanup;
    if (cleanup.failures.length > 0 && activation.outcome === "succeeded") {
      activation.outcome = "failed";
      activation.reason = "cleanup";
      activation.state = "failed";
    }
    this.activations.delete(activation.path);
    this.retained.set(activation.path, activation);
    if (!activation.terminalPublished) {
      activation.terminalPublished = true;
      await this.events.publish({
        type: "container-activation-end",
        payload: this.activationPayload(activation, {
          runsUsed: activation.runsUsed,
          state: activation.state,
          outcome: activation.outcome ?? "failed",
          ...(activation.reason ? { reason: activation.reason } : {}),
        }),
      });
    }
    activation.currentInstance = undefined;
    activation.pendingEvent = undefined;
    activation.subscription = undefined;
    return activation;
  }

  private finalizeOutcome(
    activation: SchedulerActivation,
    fallback?: { outcome: ExecutionOutcome; reason: CompletionReason },
  ): void {
    if (activation.outcome === "failed" || activation.outcome === "timed-out" || activation.outcome === "cancelled") {
      activation.state = activation.outcome === "cancelled" ? "cancelled" : "failed";
      return;
    }
    if (fallback && fallback.outcome !== "succeeded") {
      activation.outcome = fallback.outcome;
      activation.reason = fallback.reason;
      activation.state = fallback.outcome === "cancelled" ? "cancelled" : "failed";
      return;
    }
    activation.outcome = "succeeded";
    if (!activation.reason) {
      activation.reason = activation.lifetimeExpired
        ? "lifetime"
        : this.runsExhausted(activation)
          ? "runs-exhausted"
          : activation.stopInstances
            ? "exit-scope"
            : "natural";
    }
    activation.state = "completed";
  }

  private require(path: string): SchedulerActivation {
    const activation = this.activations.get(path);
    if (!activation) throw new Error(`Container '${path}' has no activation`);
    return activation;
  }

  private runsExhausted(activation: SchedulerActivation): boolean {
    return activation.schedule.runs !== "unlimited" && activation.runsUsed >= activation.schedule.runs;
  }

  private deadlinePassed(activation: SchedulerActivation): boolean {
    return activation.lifetimeDeadline !== undefined && this.clock.now() >= activation.lifetimeDeadline;
  }

  private throwIfDeadlinePassed(activation: SchedulerActivation): void {
    if (!this.deadlinePassed(activation) || activation.lifetimeExpired) return;
    activation.lifetimeExpired = true;
    activation.stopInstances = true;
    if (!activation.lifetimeStop.signal.aborted) {
      activation.lifetimeStop.abort(new CancelledError("Container lifetime expired"));
    }
  }

  private async observeDeadline(activation: SchedulerActivation): Promise<void> {
    if (this.deadlinePassed(activation) && !activation.lifetimeExpired) {
      await this.expireLifetime(activation);
    }
  }

  private armLifetime(activation: SchedulerActivation): void {
    if (activation.schedule.lifetime === undefined || activation.lifetimeDeadline === undefined) return;
    const remaining = Math.max(0, activation.lifetimeDeadline - this.clock.now());
    activation.lifetimeTimer = this.clock.setTimeout(() => {
      activation.lifetimeTask = this.expireLifetime(activation).catch(() => undefined);
    }, remaining);
    activation.resources.own({
      name: `lifetime-timer:${activation.path}`,
      close: () => {
        activation.lifetimeTimer?.clear();
        activation.lifetimeTimer = undefined;
      },
    });
  }

  private armInstanceTimeout(activation: SchedulerActivation): void {
    this.clearInstanceTimeout(activation.path);
    if (activation.schedule.timeout === undefined || !activation.currentInstance) return;
    const controller = new AbortController();
    activation.currentInstance.timeoutController = controller;
    activation.currentInstance.timeoutTimer = this.clock.setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(new TimeoutError(`Container '${activation.path}' timed out after ${activation.schedule.timeout}ms`));
      }
    }, activation.schedule.timeout);
  }

  private async expireLifetime(activation: SchedulerActivation): Promise<void> {
    if (activation.lifetimePublished && activation.lifetimeExpired) return;
    activation.lifetimeExpired = true;
    activation.stopInstances = true;
    if (!activation.lifetimeStop.signal.aborted) {
      activation.lifetimeStop.abort(new CancelledError("Container lifetime expired"));
    }
    if (activation.state === "waiting" || activation.state === "initializing") this.markDraining(activation);
    if (activation.closing) return;
    try {
      await activation.subscription?.stop();
    } catch (error) {
      activation.cleanup = {
        failures: [
          ...(activation.cleanup?.failures ?? []),
          { name: `lifetime-stop:${activation.path}`, message: error instanceof Error ? error.message : String(error) },
        ],
      };
    }
    if (!activation.lifetimePublished && !activation.terminalPublished) {
      activation.lifetimePublished = true;
      await this.events.publish({
        type: "container-lifetime-expired",
        payload: this.activationPayload(activation, {}),
      });
      await this.events.publish({
        type: "container-draining",
        payload: this.activationPayload(activation, { reason: "lifetime" }),
      });
    }
  }

  private markDraining(activation: SchedulerActivation): void {
    if (activation.state === "failed" || activation.state === "cancelled" || activation.state === "completed") return;
    activation.state = "draining";
  }

  private async publishRunsExhausted(activation: SchedulerActivation): Promise<void> {
    if (activation.runsExhaustedPublished || activation.terminalPublished) return;
    activation.runsExhaustedPublished = true;
    await this.events.publish({
      type: "container-runs-exhausted",
      payload: this.activationPayload(activation, { runsUsed: activation.runsUsed }),
    });
  }

  private async closeSubscription(activation: SchedulerActivation): Promise<void> {
    const subscription = activation.subscription;
    if (!subscription) return;
    const failures: CleanupResult["failures"] = [];
    try {
      await subscription.stop();
    } catch (error) {
      failures.push({ name: `trigger-stop:${activation.path}`, message: error instanceof Error ? error.message : String(error) });
    }
    try {
      await subscription.dispose();
    } catch (error) {
      failures.push({ name: `trigger-dispose:${activation.path}`, message: error instanceof Error ? error.message : String(error) });
    }
    try {
      if (!activation.terminalPublished) {
        await this.events.publish({
          type: "trigger-end",
          payload: this.activationPayload(activation, { trigger: activation.schedule.trigger.type }),
        });
      }
    } catch (error) {
      failures.push({ name: `trigger-end:${activation.path}`, message: error instanceof Error ? error.message : String(error) });
    }
    activation.subscription = undefined;
    if (failures.length > 0) {
      activation.cleanup = { failures: [...(activation.cleanup?.failures ?? []), ...failures] };
      throw new Error(failures.map((failure) => `${failure.name}: ${failure.message}`).join("; "));
    }
  }

  private async disposeLateSubscription(activation: SchedulerActivation, subscription: TriggerSubscription): Promise<void> {
    const failures: CleanupResult["failures"] = [];
    try {
      await subscription.stop();
    } catch (error) {
      failures.push({ name: `late-stop:${activation.path}`, message: error instanceof Error ? error.message : String(error) });
    }
    try {
      await subscription.dispose();
    } catch (error) {
      failures.push({ name: `late-dispose:${activation.path}`, message: error instanceof Error ? error.message : String(error) });
    }
    if (failures.length > 0) {
      activation.cleanup = { failures: [...(activation.cleanup?.failures ?? []), ...failures] };
    }
  }

  private isLifetimeAbort(error: unknown, activation: SchedulerActivation): boolean {
    return activation.lifetimeStop.signal.aborted && (isCancelled(error) || error === activation.lifetimeStop.signal.reason);
  }

  private activationPayload<T extends Record<string, unknown>>(activation: SchedulerActivation, extra: T): T & {
    definitionPath: string;
    containerExecutionId: string;
    runId: string;
  } {
    return {
      definitionPath: activation.path,
      containerExecutionId: activation.executionId,
      runId: this.events.runId,
      ...extra,
    };
  }
}

export { isTimeout };
