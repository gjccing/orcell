import type { EventPublisher } from "../events/publisher.js";
import { AdmissionStopError, CancelledError, LifecycleError, TimeoutError, isAdmissionStop, isCancelled, isTimeout } from "./errors.js";
import type { Clock, ClockTimer } from "./clock.js";
import { systemClock } from "./clock.js";
import type { TriggerDeclaration, TriggerEvent, TriggerSubscription } from "../triggers/types.js";
import { cloneTriggerEvent } from "../triggers/types.js";
import type { TriggerRegistry } from "../triggers/registry.js";
import { combineSignals } from "../triggers/subscription.js";
import type { ExecutionOutcome } from "./lifecycle-state.js";
import { ResourceBag, combineCleanup, type CleanupFailure, type CleanupResult } from "./resources.js";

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
  concurrency?: number;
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
  admissionPending: boolean;
  subscriptionStopped: boolean;
  subscriptionDisposed: boolean;
  subscription?: TriggerSubscription;
  lastSuccessfulOutput: { present: boolean; value?: unknown };
  lifetimeTimer?: ClockTimer;
  lifetimeDeadline?: number;
  lifetimeStop: AbortController;
  admissionStop: AbortController;
  currentInstance?: InstanceLease;
  readonly leases: Map<string, InstanceLease>;
  highestOutputIndex: number;
  slotWaiters: Array<() => void>;
  admissionChain: Promise<void>;
  pendingEvent?: TriggerEvent;
  startedAt: number;
  resources: ResourceBag;
  closing?: Promise<SchedulerActivation>;
  lifetimeTask?: Promise<void>;
  lifetimeExpire?: Promise<void>;
  cleanup?: CleanupResult;
}

export interface SchedulerRetention {
  activeActivations: number;
  retainedActivations: number;
  summaries: number;
  leases: number;
  slotWaiters: number;
  pendingAdmissions: number;
  pendingEvents: number;
  subscriptions: number;
  timers: number;
}

export class ContainerScheduler {
  private readonly activations = new Map<string, SchedulerActivation>();
  private readonly byPath = new Map<string, SchedulerActivation[]>();
  private readonly retainedByPath = new Map<string, SchedulerActivation>();
  peakActiveInstances = 0;
  queueHighWater = 0;

  constructor(
    private readonly registry: TriggerRegistry,
    private readonly events: EventPublisher,
    private readonly clock: Clock = systemClock,
  ) {}

  get(path: string): SchedulerActivation | undefined {
    const active = this.byPath.get(path);
    return active?.at(-1) ?? this.retainedByPath.get(path);
  }

  getAll(path: string): SchedulerActivation[] {
    return [...(this.byPath.get(path) ?? [])];
  }

  getByExecution(executionId: string): SchedulerActivation | undefined {
    const active = this.activations.get(executionId);
    if (active) return active;
    for (const summary of this.retainedByPath.values()) {
      if (summary.executionId === executionId) return summary;
    }
    return undefined;
  }

  inspectRetention(): SchedulerRetention {
    let leases = 0;
    let slotWaiters = 0;
    let pendingAdmissions = 0;
    let pendingEvents = 0;
    let subscriptions = 0;
    let timers = 0;
    for (const activation of this.activations.values()) {
      leases += activation.leases.size;
      slotWaiters += activation.slotWaiters.length;
      if (activation.admissionPending) pendingAdmissions += 1;
      if (activation.pendingEvent) pendingEvents += 1;
      if (activation.subscription) subscriptions += 1;
      if (activation.lifetimeTimer) timers += 1;
      for (const lease of activation.leases.values()) {
        if (lease.timeoutTimer) timers += 1;
      }
    }
    return {
      activeActivations: this.activations.size,
      retainedActivations: 0,
      summaries: this.retainedByPath.size,
      leases,
      slotWaiters,
      pendingAdmissions,
      pendingEvents,
      subscriptions,
      timers,
    };
  }

  hasActiveActivation(path: string): boolean {
    return (this.byPath.get(path)?.length ?? 0) > 0;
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
      for (const lease of activation.leases.values()) {
        if (lease.timeoutTimer) count += 1;
      }
    }
    return count;
  }

  async begin(schedule: ContainerSchedule, input: {
    args: readonly string[];
    signal: AbortSignal;
  }): Promise<SchedulerActivation> {
    const executionId = schedule.executionId ?? schedule.path;
    if (this.activations.has(executionId)) {
      throw new Error(`Container '${schedule.path}' already has an activation`);
    }
    const startedAt = this.clock.now();
    const activation: SchedulerActivation = {
      path: schedule.path,
      executionId,
      schedule: { ...schedule, concurrency: schedule.concurrency ?? 1 },
      state: "initializing",
      runsUsed: 0,
      instanceIndex: 0,
      stopInstances: false,
      lifetimeExpired: false,
      lifetimePublished: false,
      runsExhaustedPublished: false,
      terminalPublished: false,
      admissionPending: false,
      subscriptionStopped: false,
      subscriptionDisposed: false,
      lastSuccessfulOutput: { present: false },
      lifetimeStop: new AbortController(),
      admissionStop: new AbortController(),
      leases: new Map(),
      highestOutputIndex: 0,
      slotWaiters: [],
      admissionChain: Promise.resolve(),
      startedAt,
      resources: new ResourceBag(),
      ...(schedule.lifetime !== undefined ? { lifetimeDeadline: startedAt + schedule.lifetime } : {}),
    };
    this.activations.set(executionId, activation);
    const stacked = this.byPath.get(schedule.path) ?? [];
    stacked.push(activation);
    this.byPath.set(schedule.path, stacked);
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
      this.throwIfSignalAborted(input.signal);
      await this.observeDeadline(activation);
      if (activation.lifetimeExpired || activation.closing) {
        this.markDraining(activation);
        return activation;
      }
      const provider = this.registry.resolve(schedule.trigger.type);
      provider.validateConfig(schedule.trigger.config);
      const openSignal = combineSignals([input.signal, activation.lifetimeStop.signal, activation.admissionStop.signal]) ?? input.signal;
      const subscription = await provider.open({
        config: schedule.trigger.config,
        signal: openSignal,
        args: input.args,
        definitionPath: schedule.path,
      });
      if (activation.lifetimeExpired || this.deadlinePassed(activation) || activation.closing) {
        await this.disposeLateSubscription(activation, subscription);
        this.throwIfSignalAborted(input.signal);
        await this.observeDeadline(activation);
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
      this.throwIfSignalAborted(input.signal);
      await this.observeDeadline(activation);
      if (activation.lifetimeExpired || this.deadlinePassed(activation)) {
        this.markDraining(activation);
        return activation;
      }
      activation.state = "waiting";
      return activation;
    } catch (error) {
      if (input.signal.aborted) {
      this.recordOutcome(
        schedule.path,
        isTimeout(input.signal.reason) || isTimeout(error) ? "timed-out" : "cancelled",
        isTimeout(input.signal.reason) || isTimeout(error) ? "timeout" : "cancelled",
        executionId,
      );
      await this.close(schedule.path, undefined, executionId);
        throw this.signalError(input.signal, error);
      }
      if (this.isLifetimeCancellation(error, activation, activation.lifetimeStop.signal) && !isTimeout(error)) {
        await this.expireLifetime(activation);
        this.markDraining(activation);
        return activation;
      }
      if (this.isAdmissionStop(error, activation, activation.admissionStop.signal) && !input.signal.aborted) {
        this.markDraining(activation);
        return activation;
      }
      this.recordOutcome(
        schedule.path,
        isTimeout(error) ? "timed-out" : isCancelled(error) ? "cancelled" : "failed",
        isTimeout(error) ? "timeout" : isCancelled(error) ? "cancelled" : "provider-init",
        executionId,
      );
      await this.close(schedule.path, undefined, executionId);
      throw error;
    }
  }

  async takeInstance(path: string, signal: AbortSignal): Promise<TriggerEvent | undefined> {
    return this.admit(this.require(path), signal);
  }

  async takeByExecution(executionId: string, signal: AbortSignal): Promise<TriggerEvent | undefined> {
    return this.admit(this.requireExecution(executionId), signal);
  }

  private async admit(activation: SchedulerActivation, signal: AbortSignal): Promise<TriggerEvent | undefined> {
    const path = activation.path;
    const concurrency = activation.schedule.concurrency ?? 1;
    if (concurrency === 1 && (activation.admissionPending || activation.currentInstance || activation.leases.size > 0)) {
      throw new LifecycleError(`Container '${path}' already has an active instance admission`);
    }
    if (concurrency === 1) activation.admissionPending = true;
    if (concurrency > 1) {
      await this.waitForSlot(activation, signal);
      if (activation.stopInstances || activation.lifetimeExpired || signal.aborted) {
        if (signal.aborted) this.throwIfSignalAborted(signal);
        if (activation.lifetimeExpired) this.markDraining(activation);
        return undefined;
      }
    }
    let releaseChain: () => void = () => undefined;
    if (concurrency > 1) {
      const previous = activation.admissionChain;
      activation.admissionChain = new Promise<void>((resolve) => {
        releaseChain = resolve;
      });
      await previous;
      activation.admissionPending = true;
    }
    try {
      await this.observeDeadline(activation);
      this.throwIfSignalAborted(signal);
      if (activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation)) {
        if (activation.lifetimeExpired) this.markDraining(activation);
        return undefined;
      }
      if (this.activeCount(activation) >= concurrency) {
        return undefined;
      }
      activation.state = "waiting";
      await this.events.publish({
        type: "trigger-waiting",
        payload: this.activationPayload(activation, { trigger: activation.schedule.trigger.type }),
      });
      await this.observeDeadline(activation);
      this.throwIfSignalAborted(signal);
      if (activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation)) {
        if (activation.lifetimeExpired) this.markDraining(activation);
        return undefined;
      }
      const waitSignal = combineSignals([signal, activation.lifetimeStop.signal, activation.admissionStop.signal]);
      let event: TriggerEvent | undefined;
      try {
        event = await activation.subscription?.next(waitSignal);
      } catch (error) {
        if (await this.handleProviderFailure(activation, error, signal, waitSignal, "provider-next")) {
          return undefined;
        }
        throw error;
      }
      this.throwIfSignalAborted(signal);
      await this.observeDeadline(activation);
      if (!event) return undefined;
      if (activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation)) {
        activation.pendingEvent = cloneTriggerEvent(event);
        if (activation.lifetimeExpired) this.markDraining(activation);
        return undefined;
      }
      const cloned = cloneTriggerEvent(event);
      activation.pendingEvent = undefined;
      const lease: InstanceLease = {
        index: activation.instanceIndex + 1,
        event: cloned,
      };
      activation.currentInstance = lease;
      activation.leases.set(`pending:${lease.index}`, lease);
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
      this.armInstanceTimeout(activation, lease);
      this.peakActiveInstances = Math.max(this.peakActiveInstances, this.totalActiveInstances());
      return cloned;
    } finally {
      activation.admissionPending = false;
      releaseChain();
    }
  }

  bindInstance(path: string, instanceId: string, executionId?: string): void {
    const activation = executionId ? this.activations.get(executionId) : this.byPath.get(path)?.at(-1);
    if (!activation) return;
    const lease = [...activation.leases.values()].find((item) => !item.instanceId) ?? activation.currentInstance;
    if (!lease) return;
    if (lease.instanceId && lease.instanceId !== instanceId) {
      throw new Error(`Container '${path}' instance lease is already bound`);
    }
    const pendingKey = `pending:${lease.index}`;
    activation.leases.delete(pendingKey);
    lease.instanceId = instanceId;
    activation.leases.set(instanceId, lease);
    activation.currentInstance = lease;
  }

  requestStop(path: string, reason: CompletionReason = "exit-scope", executionId?: string): void {
    const activation = executionId ? this.activations.get(executionId) : this.byPath.get(path)?.at(-1);
    if (!activation) return;
    activation.stopInstances = true;
    if (!activation.reason) activation.reason = reason;
    this.stopAdmission(activation);
  }

  instanceSignal(path: string, parent?: AbortSignal, instanceId?: string, executionId?: string): AbortSignal | undefined {
    const activation = executionId
      ? this.getByExecution(executionId)
      : this.byPath.get(path)?.at(-1);
    if (!activation) return parent;
    if (instanceId) {
      const lease = activation.leases.get(instanceId);
      if (lease?.timeoutController) return lease.timeoutController.signal;
      return parent;
    }
    if (activation.currentInstance?.timeoutController) return activation.currentInstance.timeoutController.signal;
    return parent;
  }

  claimOutput(executionId: string, index: number): boolean {
    const activation = this.activations.get(executionId);
    if (!activation || index < activation.highestOutputIndex) return false;
    activation.highestOutputIndex = index;
    return true;
  }

  recordSuccess(path: string, value: unknown, present: boolean, index?: number, executionId?: string): void {
    const activation = executionId ? this.activations.get(executionId) : this.byPath.get(path)?.at(-1);
    if (!activation || !present) return;
    const committed = index ?? activation.currentInstance?.index ?? activation.instanceIndex;
    if (committed >= activation.highestOutputIndex) {
      activation.highestOutputIndex = committed;
      activation.lastSuccessfulOutput = { present: true, value };
    }
  }

  recordOutcome(path: string, outcome: ExecutionOutcome, reason: CompletionReason, executionId?: string): void {
    const activation = executionId ? this.activations.get(executionId) : this.byPath.get(path)?.at(-1);
    if (!activation) return;
    if (activation.outcome === "failed" || activation.outcome === "timed-out") return;
    if (activation.outcome === "cancelled" && outcome !== "failed" && outcome !== "timed-out") return;
    activation.outcome = outcome;
    activation.reason = reason;
    if (outcome === "cancelled") activation.state = "cancelled";
    else if (outcome === "failed" || outcome === "timed-out") activation.state = "failed";
    if (outcome !== "succeeded") {
      activation.stopInstances = true;
      this.stopAdmission(activation);
    }
  }

  clearInstanceTimeout(path: string, instanceId?: string, executionId?: string): void {
    const activation = executionId
      ? this.getByExecution(executionId)
      : this.byPath.get(path)?.at(-1) ?? this.retainedByPath.get(path);
    const lease = instanceId ? activation?.leases.get(instanceId) : activation?.currentInstance;
    if (!lease) return;
    lease.timeoutTimer?.clear();
    lease.timeoutTimer = undefined;
    lease.timeoutUnlink?.();
    lease.timeoutUnlink = undefined;
    lease.timeoutController = undefined;
  }

  ownInstanceTimeout(path: string, instance: { instanceId?: string; own(resource: { name: string; close(): void }): void; cancel(reason?: unknown): void }, executionId?: string): void {
    const activation = executionId ? this.activations.get(executionId) : this.byPath.get(path)?.at(-1);
    const lease = instance.instanceId
      ? activation?.leases.get(instance.instanceId) ?? activation?.currentInstance
      : activation?.currentInstance;
    const timeout = lease?.timeoutController?.signal;
    if (!activation || !lease || !timeout) return;
    const onTimeout = () => instance.cancel(timeout.reason);
    if (timeout.aborted) onTimeout();
    else timeout.addEventListener("abort", onTimeout);
    lease.timeoutUnlink = () => timeout.removeEventListener("abort", onTimeout);
    instance.own({
      name: `instance-timeout:${path}`,
      close: () => {
        timeout.removeEventListener("abort", onTimeout);
        lease.timeoutUnlink = undefined;
      },
    });
  }

  async finishInstance(path: string, outcome: ExecutionOutcome, reason?: CompletionReason, instanceId?: string, executionId?: string): Promise<boolean> {
    const activation = executionId ? this.requireExecution(executionId) : this.require(path);
    const lease = instanceId ? activation.leases.get(instanceId) ?? [...activation.leases.values()].find((item) => item.instanceId === instanceId) : activation.currentInstance;
    this.clearInstanceTimeout(path, lease?.instanceId);
    if (lease?.instanceId) activation.leases.delete(lease.instanceId);
    else if (lease) activation.leases.delete(`pending:${lease.index}`);
    if (activation.currentInstance === lease) activation.currentInstance = [...activation.leases.values()].at(-1);
    activation.pendingEvent = undefined;
    activation.admissionPending = false;
    this.releaseSlot(activation);
    if (outcome !== "succeeded") {
      this.recordOutcome(path, outcome, reason ?? (outcome === "cancelled" ? "cancelled" : outcome === "timed-out" ? "timeout" : "body"));
      this.cancelLeases(activation);
      return false;
    }
    await this.observeDeadline(activation);
    if (this.runsExhausted(activation)) {
      await this.publishRunsExhausted(activation);
    }
    if (activation.leases.size > 0) {
      activation.state = "running";
      return !(activation.stopInstances || activation.lifetimeExpired || this.runsExhausted(activation));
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

  async close(path: string, fallback?: { outcome: ExecutionOutcome; reason: CompletionReason }, executionId?: string): Promise<SchedulerActivation | undefined> {
    const activation = executionId
      ? this.activations.get(executionId) ?? this.getByExecution(executionId)
      : this.byPath.get(path)?.at(-1) ?? this.retainedByPath.get(path);
    if (!activation) return undefined;
    if (!this.activations.has(activation.executionId)) return activation;
    if (activation.closing) return activation.closing;
    activation.closing = this.closeOnce(activation, fallback);
    return activation.closing;
  }

  async closeByExecution(executionId: string, fallback?: { outcome: ExecutionOutcome; reason: CompletionReason }): Promise<SchedulerActivation | undefined> {
    const activation = this.getByExecution(executionId);
    if (!activation) return undefined;
    return this.close(activation.path, fallback, executionId);
  }

  async closeAll(fallback?: { outcome: ExecutionOutcome; reason: CompletionReason }): Promise<CleanupResult> {
    const failures: CleanupResult["failures"] = [];
    for (const activation of [...this.activations.values()].reverse()) {
      const path = activation.path;
      try {
        const closed = await this.close(path, fallback, activation.executionId);
        if (closed?.cleanup) failures.push(...closed.cleanup.failures);
      } catch (error) {
        failures.push({
          name: `scheduler:${path}`,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return combineCleanup({ failures });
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
    if (activation.lifetimeExpire) {
      try {
        await activation.lifetimeExpire;
      } catch {
        /* Lifetime cleanup failures are recorded on the activation. */
      }
    }
    this.stopAdmission(activation);
    activation.lifetimeTimer?.clear();
    activation.lifetimeTimer = undefined;
    for (const lease of activation.leases.values()) this.clearLeaseTimeout(lease);
    this.finalizeOutcome(activation, fallback);
    const cleanup = await activation.resources.close();
    this.mergeCleanup(activation, cleanup);
    if ((activation.cleanup?.failures.length ?? 0) > 0 && activation.outcome === "succeeded") {
      activation.outcome = "failed";
      activation.reason = "cleanup";
      activation.state = "failed";
    }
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
    this.activations.delete(activation.executionId);
    const stacked = (this.byPath.get(activation.path) ?? []).filter((item) => item !== activation);
    if (stacked.length > 0) this.byPath.set(activation.path, stacked);
    else this.byPath.delete(activation.path);
    const summary = this.summarize(activation);
    this.retainedByPath.set(activation.path, summary);
    this.releaseActivation(activation);
    return summary;
  }

  private summarize(activation: SchedulerActivation): SchedulerActivation {
    return {
      path: activation.path,
      executionId: activation.executionId,
      schedule: { ...activation.schedule },
      state: activation.state,
      ...(activation.outcome ? { outcome: activation.outcome } : {}),
      ...(activation.reason ? { reason: activation.reason } : {}),
      runsUsed: activation.runsUsed,
      instanceIndex: activation.instanceIndex,
      stopInstances: activation.stopInstances,
      lifetimeExpired: activation.lifetimeExpired,
      lifetimePublished: activation.lifetimePublished,
      runsExhaustedPublished: activation.runsExhaustedPublished,
      terminalPublished: activation.terminalPublished,
      admissionPending: false,
      subscriptionStopped: activation.subscriptionStopped,
      subscriptionDisposed: activation.subscriptionDisposed,
      lastSuccessfulOutput: { ...activation.lastSuccessfulOutput },
      lifetimeStop: new AbortController(),
      admissionStop: new AbortController(),
      leases: new Map(),
      highestOutputIndex: activation.highestOutputIndex,
      slotWaiters: [],
      admissionChain: Promise.resolve(),
      startedAt: activation.startedAt,
      resources: new ResourceBag(),
      ...(activation.cleanup ? { cleanup: { failures: activation.cleanup.failures.map((item) => ({ ...item })) } } : {}),
    };
  }

  private releaseActivation(activation: SchedulerActivation): void {
    activation.currentInstance = undefined;
    activation.leases.clear();
    activation.pendingEvent = undefined;
    activation.subscription = undefined;
    activation.admissionPending = false;
    activation.slotWaiters = [];
    activation.lifetimeTimer = undefined;
    activation.lifetimeTask = undefined;
    activation.lifetimeExpire = undefined;
    this.releaseSlot(activation);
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
    const activation = this.byPath.get(path)?.at(-1);
    if (!activation) throw new Error(`Container '${path}' has no activation`);
    return activation;
  }

  private requireExecution(executionId: string): SchedulerActivation {
    const activation = this.activations.get(executionId);
    if (!activation) throw new Error(`Container execution '${executionId}' has no activation`);
    return activation;
  }

  private totalActiveInstances(): number {
    let count = 0;
    for (const activation of this.activations.values()) count += activation.leases.size;
    return count;
  }

  private activeCount(activation: SchedulerActivation): number {
    return activation.leases.size;
  }

  private async waitForSlot(activation: SchedulerActivation, signal: AbortSignal): Promise<void> {
    while (this.activeCount(activation) >= (activation.schedule.concurrency ?? 1)) {
      if (activation.stopInstances || activation.lifetimeExpired || activation.admissionStop.signal.aborted || signal.aborted) return;
      this.queueHighWater = Math.max(this.queueHighWater, activation.slotWaiters.length + 1);
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          reject(this.signalError(signal));
        };
        const onStop = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        if (signal.aborted) {
          reject(this.signalError(signal));
          return;
        }
        if (activation.admissionStop.signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        activation.admissionStop.signal.addEventListener("abort", onStop, { once: true });
        activation.slotWaiters.push(() => {
          signal.removeEventListener("abort", onAbort);
          activation.admissionStop.signal.removeEventListener("abort", onStop);
          resolve();
        });
      });
    }
  }

  private releaseSlot(activation: SchedulerActivation): void {
    const waiter = activation.slotWaiters.shift();
    waiter?.();
  }

  private stopAdmission(activation: SchedulerActivation): void {
    if (!activation.admissionStop.signal.aborted) {
      activation.admissionStop.abort(new AdmissionStopError());
    }
    const waiters = activation.slotWaiters.splice(0, activation.slotWaiters.length);
    for (const waiter of waiters) waiter();
  }

  private cancelLeases(activation: SchedulerActivation): void {
    for (const lease of activation.leases.values()) {
      if (lease.timeoutController && !lease.timeoutController.signal.aborted) {
        lease.timeoutController.abort(new CancelledError());
      }
    }
  }

  private runsExhausted(activation: SchedulerActivation): boolean {
    return activation.schedule.runs !== "unlimited" && activation.runsUsed >= activation.schedule.runs;
  }

  private deadlinePassed(activation: SchedulerActivation): boolean {
    return activation.lifetimeDeadline !== undefined && this.clock.now() >= activation.lifetimeDeadline;
  }

  private async observeDeadline(activation: SchedulerActivation): Promise<void> {
    if (this.deadlinePassed(activation) || activation.lifetimeStop.signal.aborted) {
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

  private armInstanceTimeout(activation: SchedulerActivation, lease = activation.currentInstance): void {
    if (!lease) return;
    this.clearLeaseTimeout(lease);
    if (activation.schedule.timeout === undefined) return;
    const controller = new AbortController();
    lease.timeoutController = controller;
    lease.timeoutTimer = this.clock.setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(new TimeoutError(`Container '${activation.path}' timed out after ${activation.schedule.timeout}ms`));
      }
    }, activation.schedule.timeout);
  }

  private clearLeaseTimeout(lease: InstanceLease): void {
    lease.timeoutTimer?.clear();
    lease.timeoutTimer = undefined;
    lease.timeoutUnlink?.();
    lease.timeoutUnlink = undefined;
    lease.timeoutController = undefined;
  }

  private async expireLifetime(activation: SchedulerActivation): Promise<void> {
    if (activation.lifetimeExpire) return activation.lifetimeExpire;
    activation.lifetimeExpire = this.expireLifetimeOnce(activation);
    return activation.lifetimeExpire;
  }

  private async expireLifetimeOnce(activation: SchedulerActivation): Promise<void> {
    activation.lifetimeExpired = true;
    activation.stopInstances = true;
    this.stopAdmission(activation);
    if (!activation.lifetimeStop.signal.aborted) {
      activation.lifetimeStop.abort(new CancelledError("Container lifetime expired"));
    }
    if (activation.state === "waiting" || activation.state === "initializing") this.markDraining(activation);
    if (activation.closing) return;
    if (activation.subscription) {
      try {
        await this.stopSubscription(activation, activation.subscription);
      } catch (error) {
        this.recordCleanup(activation, {
          name: `lifetime-stop:${activation.path}`,
          message: error instanceof Error ? error.message : String(error),
        });
      }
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

  private async stopSubscription(activation: SchedulerActivation, subscription: TriggerSubscription): Promise<void> {
    if (activation.subscriptionStopped) return;
    activation.subscriptionStopped = true;
    await subscription.stop();
  }

  private async disposeSubscription(activation: SchedulerActivation, subscription: TriggerSubscription): Promise<void> {
    if (activation.subscriptionDisposed) return;
    activation.subscriptionDisposed = true;
    await subscription.dispose();
  }

  private async closeSubscription(activation: SchedulerActivation): Promise<void> {
    const subscription = activation.subscription;
    if (!subscription) return;
    const failures: CleanupFailure[] = [];
    try {
      await this.stopSubscription(activation, subscription);
    } catch (error) {
      failures.push({ name: `trigger-stop:${activation.path}`, message: error instanceof Error ? error.message : String(error) });
    }
    try {
      await this.disposeSubscription(activation, subscription);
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
    for (const failure of failures) this.recordCleanup(activation, failure);
  }

  private async disposeLateSubscription(activation: SchedulerActivation, subscription: TriggerSubscription): Promise<void> {
    try {
      await this.stopSubscription(activation, subscription);
    } catch (error) {
      this.recordCleanup(activation, {
        name: `late-stop:${activation.path}`,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      await this.disposeSubscription(activation, subscription);
    } catch (error) {
      this.recordCleanup(activation, {
        name: `late-dispose:${activation.path}`,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private recordCleanup(activation: SchedulerActivation, failure: CleanupFailure): void {
    activation.cleanup = combineCleanup(activation.cleanup ?? { failures: [] }, { failures: [failure] });
  }

  private mergeCleanup(activation: SchedulerActivation, result: CleanupResult): void {
    activation.cleanup = combineCleanup(activation.cleanup ?? { failures: [] }, result);
  }

  private async handleProviderFailure(
    activation: SchedulerActivation,
    error: unknown,
    signal: AbortSignal,
    waitSignal: AbortSignal | undefined,
    reason: CompletionReason,
  ): Promise<boolean> {
    if (signal.aborted) throw this.signalError(signal, error);
    if (isTimeout(error)) {
      this.recordOutcome(activation.path, "timed-out", "timeout", activation.executionId);
      throw error;
    }
    if (this.isLifetimeCancellation(error, activation, waitSignal)) {
      await this.expireLifetime(activation);
      this.markDraining(activation);
      return true;
    }
    if (this.isAdmissionStop(error, activation, waitSignal)) {
      this.markDraining(activation);
      return true;
    }
    this.recordOutcome(
      activation.path,
      isCancelled(error) ? "cancelled" : "failed",
      isCancelled(error) ? "cancelled" : reason,
      activation.executionId,
    );
    throw error;
  }

  private isLifetimeCancellation(error: unknown, activation: SchedulerActivation, waitSignal?: AbortSignal): boolean {
    const lifetime = activation.lifetimeStop.signal;
    if (!lifetime.aborted) return false;
    if (error === lifetime.reason) return true;
    if (waitSignal?.aborted && waitSignal.reason === lifetime.reason && isCancelled(error)) return true;
    return false;
  }

  private isAdmissionStop(error: unknown, activation: SchedulerActivation, waitSignal?: AbortSignal): boolean {
    const admission = activation.admissionStop.signal;
    if (!admission.aborted) return false;
    if (isAdmissionStop(error) || error === admission.reason) return true;
    if (waitSignal?.aborted && isAdmissionStop(waitSignal.reason) && (isAdmissionStop(error) || isCancelled(error))) return true;
    return false;
  }

  private throwIfSignalAborted(signal: AbortSignal): void {
    if (!signal.aborted) return;
    throw this.signalError(signal);
  }

  private signalError(signal: AbortSignal, error?: unknown): Error {
    if (isTimeout(error) || isTimeout(signal.reason)) {
      if (error instanceof TimeoutError) return error;
      if (signal.reason instanceof TimeoutError) return signal.reason;
      return new TimeoutError(String(signal.reason ?? error ?? "Container timed out"));
    }
    if (error instanceof CancelledError) return error;
    if (signal.reason instanceof CancelledError) return signal.reason;
    if (isCancelled(error) && error instanceof Error) return error;
    return new CancelledError();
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
