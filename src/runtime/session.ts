import { AsyncLocalStorage } from "node:async_hooks";
import type { JoinMode, Step } from "../core/types.js";
import { loggedScope } from "../events/identity.js";
import type { EventListener } from "../events/types.js";
import type { EventPublisher } from "../events/publisher.js";
import { DEFAULT_LIVE_HISTORY_LIMIT, type RunStateProjector, type RunSnapshot } from "../events/projector.js";
import type { WorkflowContext } from "./context.js";
import { CancelledError, LifecycleError, asError, isAdmissionStop, isCancelled, isLifecycleError, isTimeout, throwIfAborted, TimeoutError } from "./errors.js";
import { ContainerScheduler, type CompletionReason, type ContainerSchedule } from "./scheduler.js";
import type { Clock } from "./clock.js";
import { systemClock } from "./clock.js";
import type { ExpressionEvaluator } from "./executor.js";
import { invokeStep } from "./invoke.js";
import { runNode, type ActiveVisit, type NodeCall } from "./lifecycle.js";
import type { ExecutorRegistry } from "./registry.js";
import {
  ContainerLifecycle,
  outcomeFromError,
  runWithBranchLifecycle,
  runWithInstanceLifecycle,
  type ContainerExecution,
  type ContainerInstance,
  type ExecutionOutcome,
} from "./container-execution.js";
import { commitInstanceContext } from "./instances.js";
import { StateConflictError } from "./errors.js";
import { cleanupMessage, combineCleanup, type CleanupResult } from "./resources.js";
import { createDefaultTriggerRegistry } from "../triggers/defaults.js";
import type { TriggerDeclaration } from "../triggers/types.js";
import type { TriggerRegistry } from "../triggers/registry.js";
import {
  BranchBudget,
  DEFAULT_MAX_BRANCHES,
  allRaceFailed,
  createBranchIdentity,
  detectWriteConflicts,
  firstControlError,
  mergeWrites,
  publishBranchEnd,
  publishBranchStart,
  type BranchOutcome,
  type ParallelBranchSpec,
} from "./parallel.js";

interface PendingOutput {
  path: string;
  value: unknown;
  execution: ContainerExecution;
  instance: ContainerInstance;
}

interface OutputCall {
  expression: string;
  scopes: readonly string[];
}

interface InstanceBinding {
  path: string;
  instanceId: string;
  token: symbol;
}

interface BranchFrame {
  branchId: string;
  branchKey: string;
  wf: WorkflowContext;
  current?: ActiveVisit;
  isolatedOpen: string[];
  controller: AbortController;
  budgetHeld: boolean;
}

interface InstanceFrame {
  path: string;
  executionId: string;
  instance: ContainerInstance;
  index: number;
  wf: WorkflowContext;
  isolatedOpen: string[];
  isolated: boolean;
  parentWf: WorkflowContext;
  base: Map<string, number>;
  concurrent: boolean;
  current?: ActiveVisit;
}

type RuntimeFrame =
  | { kind: "branch"; branch: BranchFrame; parent?: RuntimeFrame }
  | { kind: "instance"; instance: InstanceFrame; parent?: RuntimeFrame };

const frameStore = new AsyncLocalStorage<RuntimeFrame>();

interface RaceState {
  index: number;
  candidateSeq: number;
  pending: boolean;
  settled: boolean;
  waiters: Array<() => void>;
}

interface RaceLease {
  gate: RaceGate;
  index: number;
  parent?: RaceLease;
}

/** Preserve race winner order when invocation cleanup outlasts artifact completion. */
class RaceGate {
  private seq = 0;
  private readonly states: RaceState[];

  constructor(count: number) {
    this.states = Array.from({ length: count }, (_, index) => ({
      index,
      candidateSeq: 0,
      pending: false,
      settled: false,
      waiters: [],
    }));
  }

  lease(index: number, parent?: RaceLease): RaceLease {
    return { gate: this, index, parent };
  }

  beginWork(index: number): void {
    const state = this.states[index];
    if (!state || state.settled) return;
    state.pending = false;
    this.notify(state);
  }

  noteCandidate(index: number, ok: boolean): void {
    const state = this.states[index];
    if (!state || state.settled || !ok) return;
    state.candidateSeq = ++this.seq;
    state.pending = true;
    this.notify(state);
  }

  settle(index: number): void {
    const state = this.states[index];
    if (!state || state.settled) return;
    state.settled = true;
    state.pending = false;
    this.notify(state);
  }

  async waitForEarlier(index: number, signal: AbortSignal): Promise<void> {
    const current = this.states[index];
    if (!current || current.candidateSeq === 0) return;
    while (true) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new CancelledError();
      }
      const blocker = this.states.find((state) =>
        state.index !== index
        && !state.settled
        && state.pending
        && state.candidateSeq > 0
        && (current.candidateSeq === 0 || state.candidateSeq < current.candidateSeq)
      );
      if (!blocker) return;
      await this.wait(blocker, signal);
    }
  }

  private wait(state: RaceState, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(signal.reason instanceof Error ? signal.reason : new CancelledError());
      };
      const waiter = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        const index = state.waiters.indexOf(waiter);
        if (index >= 0) state.waiters.splice(index, 1);
      };
      if (signal.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new CancelledError());
        return;
      }
      state.waiters.push(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private notify(state: RaceState): void {
    const waiters = state.waiters.splice(0);
    for (const waiter of waiters) waiter();
  }
}

const raceStore = new AsyncLocalStorage<RaceLease>();

function walkRaceLease(visit: (lease: RaceLease) => void): void {
  let lease = raceStore.getStore();
  while (lease) {
    visit(lease);
    lease = lease.parent;
  }
}

function innermostInstance(frame: RuntimeFrame | undefined): InstanceFrame | undefined {
  return frame?.kind === "instance" ? frame.instance : undefined;
}

function innermostBranch(frame: RuntimeFrame | undefined): BranchFrame | undefined {
  let current = frame;
  while (current) {
    if (current.kind === "branch") return current.branch;
    current = current.parent;
  }
  return undefined;
}

/** Runtime session for one run. It executes steps and expressions; it does not walk a workflow tree. */
export class Runtime {
  readonly lifecycle: ContainerLifecycle;
  private readonly evaluatedOutputs = new Set<string>();
  private readonly pendingOutputs = new Map<string, PendingOutput>();
  private readonly rootIsolatedOpen: string[] = [];
  private readonly triggers: TriggerRegistry;
  private readonly bindings = new Map<string, InstanceBinding>();
  readonly scheduler: ContainerScheduler;
  private lastRootOutput: { present: boolean; value?: unknown } = { present: false };
  private lastRootIndex = 0;
  private schedulerCleanup: CleanupResult = { failures: [] };
  private readonly branchBudget: BranchBudget;
  private rootCurrent: ActiveVisit | undefined;
  private readonly rootWf: WorkflowContext;

  constructor(
    wf: WorkflowContext,
    readonly events: EventPublisher,
    readonly registry: ExecutorRegistry,
    readonly expressions: ExpressionEvaluator,
    readonly runSignal?: AbortSignal,
    private readonly projector?: RunStateProjector,
    lifecycle?: ContainerLifecycle,
    triggers?: TriggerRegistry,
    clock: Clock = systemClock,
    maxBranches = DEFAULT_MAX_BRANCHES,
  ) {
    this.rootWf = wf;
    this.lifecycle = lifecycle ?? new ContainerLifecycle(events, runSignal);
    this.triggers = triggers ?? createDefaultTriggerRegistry();
    this.scheduler = new ContainerScheduler(this.triggers, events, clock);
    this.branchBudget = new BranchBudget(maxBranches);
  }

  get wf(): WorkflowContext {
    const frame = frameStore.getStore();
    if (!frame) return this.rootWf;
    return frame.kind === "branch" ? frame.branch.wf : frame.instance.wf;
  }

  get current(): ActiveVisit | undefined {
    const frame = frameStore.getStore();
    if (!frame) return this.rootCurrent;
    return frame.kind === "branch" ? frame.branch.current : frame.instance.current;
  }

  set current(visit: ActiveVisit | undefined) {
    const frame = frameStore.getStore();
    if (!frame) this.rootCurrent = visit;
    else if (frame.kind === "branch") frame.branch.current = visit;
    else frame.instance.current = visit;
  }

  get branchId(): string | undefined {
    return innermostBranch(frameStore.getStore())?.branchId;
  }

  get isolatedOpen(): string[] {
    const frame = frameStore.getStore();
    if (!frame) return this.rootIsolatedOpen;
    return frame.kind === "branch" ? frame.branch.isolatedOpen : frame.instance.isolatedOpen;
  }

  get signal(): AbortSignal | undefined {
    const stored = frameStore.getStore();
    const frame = innermostInstance(stored);
    const path = this.lifecycle.current?.definitionPath;
    const timeout = path
      ? this.scheduler.instanceSignal(path, undefined, frame?.instance.instanceId, frame?.executionId ?? this.lifecycle.current?.executionId)
      : undefined;
    if (timeout?.aborted) return timeout;
    const branch = stored?.kind === "branch" ? stored.branch.controller.signal : undefined;
    const base = this.lifecycle.currentSignal() ?? this.runSignal;
    if (branch?.aborted) return branch;
    if (branch && base) return AbortSignal.any([branch, base]);
    return branch ?? base;
  }

  inspectBranches() {
    return this.branchBudget.inspect();
  }

  subscribe(listener: EventListener): () => void {
    return this.events.subscribe(listener);
  }

  getRunSnapshot(): RunSnapshot {
    return this.projector?.snapshot() ?? {
      status: "unknown",
      observed: true,
      nodes: [],
      containers: [],
      history: {
        mode: "bounded",
        truncated: false,
        limit: DEFAULT_LIVE_HISTORY_LIMIT,
        retained: { executions: 0, instances: 0, visits: 0, attempts: 0 },
        executions: { started: 0, succeeded: 0, failed: 0, cancelled: 0, timedOut: 0 },
        instances: { started: 0, succeeded: 0, failed: 0, cancelled: 0, timedOut: 0 },
        visits: { started: 0, succeeded: 0, failed: 0, cancelled: 0 },
      },
    };
  }

  pendingOutputCount(): number {
    return this.pendingOutputs.size;
  }

  evaluatedOutputCount(): number {
    return this.evaluatedOutputs.size;
  }

  async openRoot(): Promise<void> {
    await this.lifecycle.openRoot();
  }

  /** Explicit instance creation for non-scheduled callers. Scheduled containers admit instances through the scheduler. */
  async startInstance(): Promise<void> {
    const execution = this.lifecycle.current;
    if (!execution) throw new LifecycleError("Cannot start an instance before a container execution is open");
    if (this.scheduler.hasActiveActivation(execution.definitionPath)) {
      throw new LifecycleError(`Cannot start an instance of scheduled container '${execution.definitionPath}'`);
    }
    if (execution.currentInstance && execution.currentInstance.state !== "closed") return;
    await execution.startInstance();
  }

  async enterContainer(path: string, isolated = false): Promise<void> {
    const parent = this.lifecycle.current;
    if (path !== "/" && parent && (!parent.currentInstance || parent.currentInstance.state !== "running")) {
      throw new Error(`Cannot enter '${path}' because parent '${parent.definitionPath}' has no running instance`);
    }
    await this.lifecycle.sync(path === "/" ? [] : path.slice(1).split("/"));
    if (isolated) {
      this.wf.enterIsolation(path === "/" ? [] : path.slice(1).split("/"));
      this.isolatedOpen.push(path);
    }
  }

  sealIsolation(path: string): void {
    if (this.isolatedOpen.at(-1) !== path) {
      throw new Error(`Cannot seal isolation for '${path}'`);
    }
    this.wf.sealIsolation();
  }

  /**
   * Open the container trigger and bind the first event to this instance.
   * Delegates to the scheduler admission path.
   */
  async startContainerTrigger(path: string, declaration: TriggerDeclaration): Promise<void> {
    await this.beginActivation(path, {
      path,
      trigger: declaration,
      runs: 1,
    });
    const admitted = await this.takeInstance(path, false);
    if (!admitted) throw new Error(`Trigger '${declaration.type}' completed without an event`);
  }

  async leaveContainer(path: string): Promise<void> {
    const scopes = path === "/" ? [] : path.slice(1).split("/");
    const parent = scopes.slice(0, -1);
    await this.closeActivation(path, { outcome: "succeeded", reason: "natural" }, this.executionFor(path)?.executionId);
    await this.lifecycle.sync(parent);
    this.reconcileIsolation();
  }

  private reconcileIsolation(): void {
    const open = new Set(this.lifecycle.openPaths());
    while (this.isolatedOpen.length > 0) {
      const path = this.isolatedOpen.at(-1)!;
      if (open.has(path)) break;
      this.wf.leaveIsolation(path === "/" ? [] : path.slice(1).split("/"));
      this.isolatedOpen.pop();
    }
  }

  /**
   * Complete a nested container: evaluate output, hold it, close, then commit the return.
   * Goto sync uses leaveContainer and skips output.
   */
  async completeContainer(path: string, output?: OutputCall, isolated = false): Promise<void> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot complete container '${path}' because the current container is '${execution?.definitionPath ?? "none"}'`);
    }
    if (this.scheduler.getByExecution(execution.executionId) && this.bindings.has(path)) {
      await this.finishInstance(path, output, isolated);
      await this.leaveContainer(path);
      return;
    }
    const instance = execution.currentInstance;
    if (!instance || instance.state === "closed") {
      throw new Error(`Container '${path}' has no running instance`);
    }
    if (output) await this.evaluateContainerOutput(execution, instance, output);
    try {
      await this.lifecycle.leave(path);
    } catch (error) {
      this.releaseInstanceState(instance.instanceId);
      this.reconcileIsolation();
      throw error;
    }
    this.reconcileIsolation();
    await this.commitPendingOutput(
      instance.instanceId,
      execution.outcome === "succeeded" && instance.outcome === "succeeded",
      isolated,
    );
  }

  /** Evaluate a declared root output while the worker is still open. Commit happens after root cleanup. */
  async finishRootBody(fallback: unknown, output?: OutputCall): Promise<unknown> {
    if (this.lastRootOutput.present) return this.lastRootOutput.value;
    if (!output) return fallback;
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== "/") {
      throw new Error("Root output requires the root container");
    }
    const instance = execution.currentInstance;
    if (!instance || instance.state === "closed") return fallback;
    const value = await this.evaluateContainerOutput(execution, instance, output);
    return value;
  }

  /** Publish a successful root return after cleanup and terminal outcome commit. */
  async commitRootOutput(): Promise<void> {
    const pending = [...this.pendingOutputs.values()].find((item) => item.path === "/");
    if (!pending) return;
    const succeeded = pending.execution.outcome === "succeeded" && pending.instance.outcome === "succeeded";
    await this.commitPendingOutput(pending.instance.instanceId, succeeded);
  }

  discardPendingOutputs(): void {
    this.pendingOutputs.clear();
    this.evaluatedOutputs.clear();
  }

  async syncContainers(scopes: readonly string[]): Promise<void> {
    await this.lifecycle.sync(scopes);
    this.reconcileIsolation();
  }

  /** Leave containers that are not ancestors of `scopes`. Skips their output. */
  async unwindContainers(scopes: readonly string[]): Promise<void> {
    const open = this.lifecycle.openPaths();
    for (const path of [...open].reverse()) {
      if (path === "/") continue;
      const keep = path === "/" || scopes.some((_, index) => `/${scopes.slice(0, index + 1).join("/")}` === path) || (scopes.length === 0 && path === "/");
      if (keep) continue;
      const stillNeeded = ancestorKept(path, scopes);
      if (!stillNeeded) {
        this.scheduler.requestStop(path, "goto");
        this.scheduler.recordOutcome(path, "succeeded", "goto");
      }
    }
    await this.syncContainers(scopes);
  }

  async beginActivation(path: string, schedule: ContainerSchedule): Promise<void> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot activate '${path}' because the current container is '${execution?.definitionPath ?? "none"}'`);
    }
    if (execution.currentInstance && execution.currentInstance.state !== "closed") {
      throw new LifecycleError(`Cannot activate scheduled container '${path}' while a manual instance is running`);
    }
    const signal = execution.signal;
    if ((schedule.concurrency ?? 1) > 1) execution.allowConcurrentInstances = true;
    await this.scheduler.begin({ ...schedule, path, executionId: execution.executionId, concurrency: schedule.concurrency ?? 1 }, { args: this.wf.args(), signal });
    execution.own({
      name: `scheduler:${path}`,
      close: async () => {
        await this.closeActivation(path, undefined, execution.executionId);
      },
    });
  }

  async takeInstance(path: string, isolated = false): Promise<boolean> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot take an instance of '${path}'`);
    }
    if (execution.currentInstance && execution.currentInstance.state !== "closed") {
      throw new LifecycleError(`Container '${path}' already has an active instance admission`);
    }
    if (this.scheduler.getByExecution(execution.executionId)?.admissionPending) {
      throw new LifecycleError(`Container '${path}' already has an active instance admission`);
    }
    const signal = execution.signal;
    let event;
    try {
      event = await this.scheduler.takeByExecution(execution.executionId, signal);
    } catch (error) {
      if (isLifecycleError(error)) throw error;
      const outcome = outcomeFromError(error, signal);
      this.scheduler.recordOutcome(path, outcome, isTimeout(error) ? "timeout" : outcome === "cancelled" ? "cancelled" : "provider-next");
      throw error;
    }
    if (!event) return false;
    if (!execution.currentInstance || execution.currentInstance.state === "closed") {
      await execution.startInstance();
    }
    const instance = execution.currentInstance;
    if (!instance) throw new Error(`Container '${path}' has no running instance`);
    this.scheduler.bindInstance(path, instance.instanceId, execution.executionId);
    const token = this.wf.bindTrigger(event);
    this.bindings.set(path, { path, instanceId: instance.instanceId, token });
    if (isolated) {
      this.wf.enterIsolation(path === "/" ? [] : path.slice(1).split("/"));
      this.isolatedOpen.push(path);
    }
    this.scheduler.ownInstanceTimeout(path, instance, execution.executionId);
    return true;
  }

  async finishInstance(path: string, output?: OutputCall, isolated = false): Promise<boolean> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot finish instance of '${path}'`);
    }
    const instance = execution.currentInstance;
    if (!instance) throw new Error(`Container '${path}' has no running instance`);
    const timeoutSignal = this.scheduler.instanceSignal(path, undefined, instance.instanceId, execution.executionId);
    const timeoutAlready = Boolean(timeoutSignal?.aborted && isTimeout(timeoutSignal.reason));
    try {
      if (timeoutAlready) {
        throw timeoutSignal!.reason instanceof Error ? timeoutSignal!.reason : new TimeoutError();
      }
      if (output) await this.evaluateContainerOutput(execution, instance, output);
      const pending = this.pendingOutputs.get(instance.instanceId);
      const prepared = await execution.prepareInstance("succeeded");
      const committed = prepared?.outcome === "succeeded" && !instance.signal.aborted && !this.runSignal?.aborted;
      if (isolated) {
        this.wf.leaveIsolation(path === "/" ? [] : path.slice(1).split("/"));
        this.isolatedOpen.pop();
      }
      if (!committed) {
        if (prepared) await execution.publishInstance(prepared);
        this.releaseInstanceState(instance.instanceId);
        throw new CancelledError();
      }
      await this.commitPendingOutput(instance.instanceId, true, isolated);
      if (prepared) await execution.publishInstance(prepared);
      this.releaseInstanceState(instance.instanceId);
      if (path === "/") {
        this.lastRootOutput = pending ? { present: true, value: pending.value } : this.lastRootOutput;
      } else if (pending) {
        this.scheduler.recordSuccess(path, pending.value, true);
      }
      this.unbindPath(path);
      return await this.scheduler.finishInstance(path, "succeeded", undefined, instance.instanceId, execution.executionId);
    } catch (error) {
      this.releaseInstanceState(instance.instanceId);
      const classified = classifyInstanceError(error, timeoutAlready ? timeoutSignal?.reason : undefined, instance.signal);
      await this.finishPreparedInstance(execution, instance, classified.outcome, error instanceof Error ? error.message : String(error));
      if (isolated && this.isolatedOpen.at(-1) === path) {
        this.wf.leaveIsolation(path === "/" ? [] : path.slice(1).split("/"));
        this.isolatedOpen.pop();
      }
      this.unbindPath(path);
      await this.scheduler.finishInstance(path, classified.outcome, classified.reason, instance.instanceId, execution.executionId);
      throw classified.error;
    }
  }

  requestStopInstances(path: string): void {
    const execution = this.executionFor(path);
    this.scheduler.requestStop(path, "exit-scope", execution?.executionId);
  }

  lastOutput(path: string): unknown {
    if (path === "/") return this.lastRootOutput.present ? this.lastRootOutput.value : undefined;
    const execution = this.executionFor(path);
    const activation = execution ? this.scheduler.getByExecution(execution.executionId) : this.scheduler.get(path);
    return activation?.lastSuccessfulOutput.present ? activation.lastSuccessfulOutput.value : undefined;
  }

  async finishContainers(outcome: ExecutionOutcome = "succeeded", message?: string): Promise<CleanupResult> {
    const reason: CompletionReason = outcome === "cancelled" ? "cancelled" : outcome === "timed-out" ? "timeout" : outcome === "failed" ? "body" : "natural";
    const schedulerCleanup = await this.scheduler.closeAll({ outcome, reason });
    const combinedScheduler = combineCleanup(this.schedulerCleanup, schedulerCleanup);
    const finishOutcome = outcome === "succeeded" && combinedScheduler.failures.length > 0 ? "failed" : outcome;
    const result = await this.lifecycle.finish(finishOutcome, message);
    this.branchBudget.close();
    this.reconcileIsolation();
    this.discardPendingOutputs();
    return combineCleanup(combinedScheduler, result);
  }

  async failContainers(error: unknown): Promise<CleanupResult> {
    const outcome = outcomeFromError(error, this.runSignal);
    const reason: CompletionReason = isTimeout(error) ? "timeout" : outcome === "cancelled" ? "cancelled" : "body";
    for (const path of this.lifecycle.openPaths()) {
      this.scheduler.recordOutcome(path, outcome, reason);
    }
    const schedulerCleanup = await this.scheduler.closeAll({ outcome, reason });
    const result = await this.lifecycle.finish(outcome, error instanceof Error ? error.message : String(error));
    this.branchBudget.close();
    this.reconcileIsolation();
    this.discardPendingOutputs();
    return combineCleanup(this.schedulerCleanup, schedulerCleanup, result);
  }

  /**
   * Admit and run concurrent instances of one activation.
   * Provider.next stays serialized. Each instance owns its context, timeout, and lifecycle stack.
   */
  async runInstances(
    path: string,
    isolated: boolean,
    body: (runtime: Runtime) => Promise<{ exitAll?: boolean } | void>,
    output?: OutputCall,
  ): Promise<{ exitAll: boolean; result?: unknown }> {
    const execution = this.lifecycle.current;
    if (!execution || execution.definitionPath !== path) {
      throw new Error(`Cannot run instances of '${path}'`);
    }
    execution.allowConcurrentInstances = true;
    const parentWf = this.wf;
    const parentSignal = execution.signal;
    const admission = new AbortController();
    const unlink = parentSignal
      ? () => parentSignal.removeEventListener("abort", onParentAbort)
      : undefined;
    const onParentAbort = () => {
      if (!admission.signal.aborted) admission.abort(parentSignal?.reason ?? new CancelledError());
    };
    if (parentSignal?.aborted) onParentAbort();
    else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    const running = new Set<Promise<void>>();
    let firstFailure: unknown;
    let admissionFailure: unknown;
    let exitAll = false;
    let published: { index: number; result: unknown } | undefined;
    const cancelSiblings = () => {
      if (!admission.signal.aborted) admission.abort(new CancelledError());
      for (const instance of execution.activeInstances.values()) instance.cancel();
    };
    try {
      while (!firstFailure && !exitAll && !parentSignal?.aborted && admissionFailure === undefined) {
        let event;
        try {
          event = await this.scheduler.takeByExecution(execution.executionId, admission.signal);
        } catch (error) {
          if (isAdmissionStop(error)) break;
          if (isCancelled(error) && firstFailure) break;
          if (isCancelled(error) && parentSignal?.aborted) break;
          admissionFailure = error;
          this.scheduler.recordOutcome(
            path,
            isTimeout(error) ? "timed-out" : isCancelled(error) ? "cancelled" : "failed",
            isTimeout(error) ? "timeout" : isCancelled(error) ? "cancelled" : "provider-next",
            execution.executionId,
          );
          cancelSiblings();
          break;
        }
        if (!event) break;
        let instance: ContainerInstance | undefined;
        try {
          instance = await execution.startInstance();
          this.scheduler.bindInstance(path, instance.instanceId, execution.executionId);
        } catch (error) {
          admissionFailure = error;
          this.scheduler.recordOutcome(
            path,
            isTimeout(error) ? "timed-out" : isCancelled(error) ? "cancelled" : "failed",
            isTimeout(error) ? "timeout" : isCancelled(error) ? "cancelled" : "body",
            execution.executionId,
          );
          if (instance && instance.state !== "closed") {
            instance.cancel(error);
            await execution.completeInstance(
              isCancelled(error) ? "cancelled" : isTimeout(error) ? "timed-out" : "failed",
              error instanceof Error ? error.message : String(error),
              instance.instanceId,
            );
            await this.scheduler.finishInstance(
              path,
              isCancelled(error) ? "cancelled" : isTimeout(error) ? "timed-out" : "failed",
              isTimeout(error) ? "timeout" : isCancelled(error) ? "cancelled" : "body",
              instance.instanceId,
              execution.executionId,
            );
          }
          cancelSiblings();
          break;
        }
        if (!instance) throw new Error(`Container '${path}' has no running instance`);
        const activation = this.scheduler.getByExecution(execution.executionId);
        const index = activation?.leases.get(instance.instanceId)?.index ?? activation?.instanceIndex ?? 1;
        const task = this.executeConcurrentInstance(path, isolated, body, output, execution, parentWf, event, index, instance)
          .then((result) => {
            if (result.exitAll) {
              exitAll = true;
              this.scheduler.requestStop(path, "exit-all", execution.executionId);
            } else if (result.ok && (!published || index >= published.index)) {
              published = { index, result: result.value };
            }
          })
          .catch((error) => {
            if (firstFailure === undefined && !isCancelled(error)) {
              firstFailure = error;
              this.scheduler.recordOutcome(path, isTimeout(error) ? "timed-out" : "failed", isTimeout(error) ? "timeout" : "body", execution.executionId);
              cancelSiblings();
            } else if (firstFailure === undefined && parentSignal?.aborted) {
              firstFailure = error;
            }
          })
          .finally(() => {
            running.delete(task);
          });
        running.add(task);
      }
    } finally {
      if (admissionFailure !== undefined || firstFailure !== undefined) cancelSiblings();
      else if (parentSignal?.aborted && !admission.signal.aborted) {
        admission.abort(parentSignal.reason ?? new CancelledError());
      }
      await Promise.allSettled([...running]);
      unlink?.();
    }
    if (admissionFailure !== undefined) throw admissionFailure;
    if (firstFailure !== undefined) throw firstFailure;
    if (exitAll) {
      execution.exitAll = true;
      this.requestStopInstances("/");
      return { exitAll: true };
    }
    if (parentSignal?.aborted) {
      if (isTimeout(parentSignal.reason)) throw parentSignal.reason instanceof Error ? parentSignal.reason : new TimeoutError();
      throw new CancelledError();
    }
    const activation = this.scheduler.getByExecution(execution.executionId);
    if (activation?.outcome === "failed" || activation?.outcome === "timed-out" || activation?.outcome === "cancelled") {
      throw activation.outcome === "timed-out" ? new TimeoutError() : activation.outcome === "cancelled" ? new CancelledError() : new Error(`Container '${path}' failed`);
    }
    return { exitAll: false, result: published?.result };
  }

  private async executeConcurrentInstance(
    path: string,
    isolated: boolean,
    body: (runtime: Runtime) => Promise<{ exitAll?: boolean } | void>,
    output: OutputCall | undefined,
    execution: ContainerExecution,
    parentWf: WorkflowContext,
    event: import("../triggers/types.js").TriggerEvent,
    index: number,
    instance: ContainerInstance,
  ): Promise<{ exitAll: boolean; ok: boolean; value?: unknown }> {
    const wf = parentWf.fork();
    wf.enableReadTracking();
    const frame: InstanceFrame = {
      path,
      executionId: execution.executionId,
      instance,
      index,
      wf,
      isolatedOpen: [...this.isolatedOpen],
      isolated,
      parentWf,
      base: parentWf.snapshotVersions(),
      concurrent: true,
    };
    const stack = this.lifecycle.createInstanceStack();
    const token = wf.bindTrigger(event);
    this.scheduler.ownInstanceTimeout(path, instance, execution.executionId);
    let exitAll = false;
    let instanceResult: unknown;
    let pendingValue: unknown;
    try {
      await frameStore.run({ kind: "instance", instance: frame, parent: frameStore.getStore() }, () => runWithInstanceLifecycle({
        executionId: execution.executionId,
        instance,
        stack,
      }, async () => {
        if (isolated) {
          this.wf.enterIsolation(path === "/" ? [] : path.slice(1).split("/"));
          this.isolatedOpen.push(path);
        }
        const result = await body(this);
        if (result?.exitAll) {
          exitAll = true;
          this.scheduler.requestStop(path, "exit-all", execution.executionId);
          for (const sibling of execution.activeInstances.values()) {
            if (sibling !== instance) sibling.cancel();
          }
          await execution.completeInstance("succeeded", undefined, instance.instanceId);
          wf.unbindTrigger(token);
          await this.scheduler.finishInstance(path, "succeeded", undefined, instance.instanceId, execution.executionId);
          return;
        }
        instanceResult = result && "result" in result ? result.result : result;
        const timeoutSignal = this.scheduler.instanceSignal(path, undefined, instance.instanceId, execution.executionId);
        if (timeoutSignal?.aborted && isTimeout(timeoutSignal.reason)) {
          throw timeoutSignal.reason instanceof Error ? timeoutSignal.reason : new TimeoutError();
        }
        if (output) await this.evaluateContainerOutput(execution, instance, output);
        const pending = this.pendingOutputs.get(instance.instanceId);
        pendingValue = pending?.value;
        const prepared = await execution.prepareInstance("succeeded", undefined, instance.instanceId);
        const committed = prepared?.outcome === "succeeded" && !instance.signal.aborted && !this.runSignal?.aborted;
        if (isolated && this.isolatedOpen.at(-1) === path) {
          this.wf.leaveIsolation(path === "/" ? [] : path.slice(1).split("/"));
          this.isolatedOpen.pop();
        }
        if (!committed) {
          if (prepared) await execution.publishInstance(prepared);
          throw new CancelledError();
        }
        try {
          commitInstanceContext(parentWf, {
            owner: instance.instanceId,
            context: wf,
            base: frame.base,
            isolated,
          });
        } catch (error) {
          prepared?.rejectPrepared("failed", error instanceof Error ? error.message : String(error));
          if (prepared) await execution.publishInstance(prepared, error instanceof Error ? error.message : String(error));
          this.releaseInstanceState(instance.instanceId);
          throw error;
        }
        const publish = this.scheduler.claimOutput(execution.executionId, index);
        await frameStore.exit(() => this.commitPendingOutput(instance.instanceId, true, isolated, publish));
        if (prepared) await execution.publishInstance(prepared);
        this.releaseInstanceState(instance.instanceId);
        if (path === "/" && publish) {
          this.lastRootIndex = index;
          this.lastRootOutput = pending ? { present: true, value: pending.value } : this.lastRootOutput;
        }
        if (pending && publish) this.scheduler.recordSuccess(path, pending.value, true, index, execution.executionId);
        wf.unbindTrigger(token);
        await this.scheduler.finishInstance(path, "succeeded", undefined, instance.instanceId, execution.executionId);
      }));
      return { exitAll, ok: !exitAll, value: pendingValue ?? instanceResult };
    } catch (error) {
      this.releaseInstanceState(instance.instanceId);
      const timeoutSignal = this.scheduler.instanceSignal(path, undefined, instance.instanceId, execution.executionId);
      const classified = classifyInstanceError(error, timeoutSignal?.aborted ? timeoutSignal.reason : undefined, instance.signal);
      const activation = this.scheduler.getByExecution(execution.executionId);
      if (classified.outcome === "cancelled" && activation?.stopInstances && (activation.reason === "exit-all" || activation.reason === "exit-scope")) {
        await this.finishPreparedInstance(execution, instance, "succeeded");
        wf.unbindTrigger(token);
        await this.scheduler.finishInstance(path, "succeeded", undefined, instance.instanceId, execution.executionId);
        return { exitAll: true, ok: false };
      }
      await this.finishPreparedInstance(execution, instance, classified.outcome, error instanceof Error ? error.message : String(error));
      wf.unbindTrigger(token);
      await this.scheduler.finishInstance(path, classified.outcome, classified.reason, instance.instanceId, execution.executionId);
      throw classified.error instanceof StateConflictError ? classified.error : classified.error;
    } finally {
      while (stack.length > 0 && stack.at(-1)?.definitionPath !== path && stack.length > (this.lifecycle.snapshotStack().length)) {
        const current = stack.at(-1);
        if (!current || current === execution) break;
        await current.close("failed");
        stack.pop();
        current.parent?.releaseClosedChild(current);
      }
      this.lifecycle.releaseInstanceStack(stack);
    }
  }

  /**
   * Run the generated branch functions of one parallel container.
   * Inputs have already been evaluated. Output runs after a successful join.
   */
  async runParallel(
    path: string,
    join: JoinMode,
    branches: readonly ParallelBranchSpec[],
  ): Promise<{ exitAll: boolean }> {
    this.throwIfInstanceStopped();
    const stored = frameStore.getStore();
    const parentFrame = stored?.kind === "branch" ? stored.branch : undefined;
    if (parentFrame?.budgetHeld) {
      this.branchBudget.release();
      parentFrame.budgetHeld = false;
    }
    const parentWf = this.wf;
    const parentSignal = this.signal;
    const execution = this.lifecycle.current;
    const instance = execution?.runningInstance();
    const outcomes: BranchOutcome[] = branches.map((branch) => ({
      id: branch.id,
      branchId: "",
      ok: false,
      cancelled: false,
      exitAll: false,
    }));
    const controllers = new Map<number, AbortController>();
    const running = new Map<number, Promise<void>>();
    const parentRace = raceStore.getStore();
    const race = join === "race" ? new RaceGate(branches.length) : undefined;
    let next = 0;
    let failFast: unknown;
    let winner: BranchOutcome | undefined;
    let exitAll = false;

    const cancelLosers = (keep?: BranchOutcome) => {
      for (const [index, controller] of controllers) {
        if (keep && outcomes[index] === keep) continue;
        if (!controller.signal.aborted) controller.abort(new CancelledError());
      }
    };

    const claimRaceWinner = (outcome: BranchOutcome) => {
      if (join === "race" && outcome.ok && !winner) {
        winner = outcome;
        cancelLosers(outcome);
      }
    };

    const launch = (index: number) => {
      const spec = branches[index]!;
      const task = this.executeBranch(path, spec, parentWf, parentSignal, execution, instance, outcomes[index]!, controllers, index, race, parentRace, claimRaceWinner)
        .then(() => {
          const outcome = outcomes[index]!;
          if (outcome.exitAll) {
            exitAll = true;
            cancelLosers();
            return;
          }
          if (join === "all" && !outcome.ok && failFast === undefined && !isCancelled(outcome.error)) {
            failFast = outcome.error ?? new Error(`Branch '${outcome.id}' failed`);
            cancelLosers();
            return;
          }
          if (join === "all" && !outcome.ok && failFast === undefined && parentSignal?.aborted) {
            failFast = outcome.error;
            cancelLosers();
            return;
          }
          if (join === "race" && outcome.ok && !winner) {
            winner = outcome;
            cancelLosers(outcome);
          }
        })
        .finally(() => {
          running.delete(index);
        });
      running.set(index, task);
    };

    try {
      while (next < branches.length || running.size > 0) {
        const stopStarting = Boolean(exitAll || failFast !== undefined || winner || parentSignal?.aborted);
        while (!stopStarting && next < branches.length && running.size < this.branchBudget.maxBranches) {
          launch(next);
          next += 1;
        }
        if (running.size === 0) break;
        await Promise.race(running.values());
      }
      await Promise.all(running.values());
    } finally {
      if (parentFrame && !parentFrame.budgetHeld) {
        try {
          await this.branchBudget.acquire(parentFrame.controller.signal);
          parentFrame.budgetHeld = true;
        } catch {
          /* Parent cancellation is reported by the join below. */
        }
      }
    }

    if (parentSignal?.aborted) {
      if (isTimeout(parentSignal.reason)) {
        throw parentSignal.reason instanceof Error ? parentSignal.reason : new TimeoutError();
      }
      throw new CancelledError();
    }
    if (exitAll) {
      this.requestStopInstances("/");
      return { exitAll: true };
    }
    const control = firstControlError(outcomes);
    if (join === "all") {
      if (failFast !== undefined) throw failFast;
      if (control && !winner) throw control;
      const failed = outcomes.find((item) => !item.ok);
      if (failed) throw failed.error ?? new Error(`Branch '${failed.id}' failed`);
      const committed = outcomes.map((item) => ({ id: item.id, writes: item.context!.recordedWrites(), context: item.context! }));
      detectWriteConflicts(committed);
      mergeWrites(parentWf, committed);
      return { exitAll: false };
    }
    if (winner?.context) {
      parentWf.applyWrites(winner.context.recordedWrites());
      parentWf.absorbReturns(winner.context);
      parentWf.absorbReads(winner.context);
      return { exitAll: false };
    }
    if (control) throw control;
    throw allRaceFailed(outcomes);
  }

  private async executeBranch(
    path: string,
    spec: ParallelBranchSpec,
    parentWf: WorkflowContext,
    parentSignal: AbortSignal | undefined,
    execution: ContainerExecution | undefined,
    instance: ContainerInstance | undefined,
    outcome: BranchOutcome,
    controllers: Map<number, AbortController>,
    index: number,
    race?: RaceGate,
    parentRace?: RaceLease,
    claimRaceWinner?: (outcome: BranchOutcome) => void,
  ): Promise<void> {
    const branchId = createBranchIdentity();
    const controller = new AbortController();
    controllers.set(index, controller);
    const unlink = parentSignal
      ? () => parentSignal.removeEventListener("abort", onParentAbort)
      : undefined;
    const onParentAbort = () => {
      if (!controller.signal.aborted) controller.abort(parentSignal?.reason ?? new CancelledError());
    };
    if (parentSignal?.aborted) onParentAbort();
    else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    const frame: BranchFrame = {
      branchId,
      branchKey: spec.id,
      wf: parentWf.fork(),
      isolatedOpen: [...this.isolatedOpen],
      controller,
      budgetHeld: false,
    };
    outcome.branchId = branchId;
    const stack = this.lifecycle.createBranchStack();
    const depth = stack.length;
    await publishBranchStart(this.events, {
      definitionPath: path,
      branchId,
      branchKey: spec.id,
      ...(execution ? { containerExecutionId: execution.executionId } : {}),
      ...(instance ? { containerInstanceId: instance.instanceId } : {}),
    });
    try {
      await this.branchBudget.acquire(controller.signal);
      frame.budgetHeld = true;
      const runBranch = () => frameStore.run({ kind: "branch", branch: frame, parent: frameStore.getStore() }, () => runWithBranchLifecycle({ branchId, stack }, async () => {
        const result = await spec.run(this);
        if (race) await race.waitForEarlier(index, controller.signal);
        if (result?.exitAll) outcome.exitAll = true;
        else {
          outcome.ok = true;
          outcome.context = frame.wf;
          claimRaceWinner?.(outcome);
        }
      }));
      if (race) await raceStore.run(race.lease(index, parentRace), runBranch);
      else await runBranch();
    } catch (error) {
      outcome.error = error;
      outcome.cancelled = isCancelled(error);
      outcome.context = frame.wf;
    } finally {
      try {
        await frameStore.run({ kind: "branch", branch: frame, parent: frameStore.getStore() }, () => runWithBranchLifecycle({ branchId, stack }, async () => {
          while (this.lifecycle.openPaths().length > depth) {
            const current = this.lifecycle.current;
            if (!current) break;
            await this.lifecycle.leave(current.definitionPath, outcome.ok || outcome.exitAll ? "succeeded" : "failed");
          }
        }));
      } catch (cleanupError) {
        if (outcome.ok) {
          outcome.ok = false;
          outcome.error = cleanupError;
        }
      }
      this.lifecycle.releaseBranchStack(stack);
      race?.settle(index);
      if (frame.budgetHeld) {
        this.branchBudget.release();
        frame.budgetHeld = false;
      }
      unlink?.();
      const endOutcome = outcome.exitAll || outcome.ok
        ? "succeeded"
        : isTimeout(outcome.error)
          ? "timed-out"
          : outcome.cancelled || isCancelled(outcome.error)
            ? "cancelled"
            : "failed";
      await publishBranchEnd(this.events, {
        definitionPath: path,
        branchId,
        branchKey: spec.id,
        outcome: endOutcome,
        ...(outcome.error ? { message: asError(outcome.error).message } : {}),
        ...(execution ? { containerExecutionId: execution.executionId } : {}),
        ...(instance ? { containerInstanceId: instance.instanceId } : {}),
      });
    }
  }

  cancelContainers(): void {
    this.lifecycle.cancel();
  }

  cleanupFailure(result: CleanupResult): Error | undefined {
    const message = cleanupMessage(result);
    return message ? new Error(`Container cleanup failed: ${message}`) : undefined;
  }

  runNode(call: NodeCall, body: () => Promise<void>): Promise<void> {
    return this.runNodeInContainer(call, body);
  }

  beginInvocationWork(): void {
    walkRaceLease((lease) => lease.gate.beginWork(lease.index));
  }

  bindInvocationCandidate(): ((ok: boolean) => void) | undefined {
    const leases: RaceLease[] = [];
    walkRaceLease((lease) => leases.push(lease));
    if (leases.length === 0) return undefined;
    return (ok) => {
      for (const lease of leases) lease.gate.noteCandidate(lease.index, ok);
    };
  }

  invokeStep(step: Step): Promise<unknown> {
    this.throwIfInstanceStopped();
    return invokeStep(step, this);
  }

  evaluate(expression: string, scopes: readonly string[] = []): Promise<unknown> {
    this.throwIfInstanceStopped();
    this.beginInvocationWork();
    const onCandidate = this.bindInvocationCandidate();
    return this.expressions.evaluate(expression, this.wf, scopes, {
      nodeId: this.current?.nodeId,
      visitId: this.current?.visitId,
      signal: this.signal,
      ...(this.branchId ? { branchId: this.branchId } : {}),
      ...(onCandidate ? { onCandidate } : {}),
    });
  }

  async recordInput(name: string, value: unknown, scopes: readonly string[]): Promise<void> {
    await this.events.publish({
      type: "input",
      nodeId: this.current?.nodeId,
      visitId: this.current?.visitId,
      payload: { scope: loggedScope(scopes), name, value },
    });
  }

  async recordGoto(target: string, jump: boolean, value: unknown, scopes: readonly string[]): Promise<void> {
    await this.events.publish({
      type: "goto",
      nodeId: this.current?.nodeId,
      visitId: this.current?.visitId,
      payload: { scope: loggedScope(scopes), target, jump, value },
    });
  }

  private throwIfInstanceStopped(): void {
    const frame = innermostInstance(frameStore.getStore());
    const path = this.lifecycle.current?.definitionPath;
    const timeout = path
      ? this.scheduler.instanceSignal(path, undefined, frame?.instance.instanceId, frame?.executionId ?? this.lifecycle.current?.executionId)
      : undefined;
    if (timeout?.aborted) {
      throw timeout.reason instanceof Error ? timeout.reason : new TimeoutError();
    }
    throwIfAborted(this.signal);
  }

  private async evaluateContainerOutput(
    execution: ContainerExecution,
    instance: ContainerInstance,
    output: OutputCall,
  ): Promise<unknown> {
    throwIfAborted(this.signal);
    if (this.evaluatedOutputs.has(instance.instanceId)) {
      const pending = this.pendingOutputs.get(instance.instanceId);
      if (pending) return pending.value;
      throw new Error(`Container '${execution.definitionPath}' output was already evaluated`);
    }
    this.evaluatedOutputs.add(instance.instanceId);
    const started = Date.now();
    const identity = {
      definitionPath: execution.definitionPath,
      containerExecutionId: execution.executionId,
      containerInstanceId: instance.instanceId,
      ...(execution.parent ? { parentExecutionId: execution.parent.executionId } : {}),
      ...(instance.parentInstanceId ? { parentInstanceId: instance.parentInstanceId } : {}),
    };
    await this.events.publish({ type: "container-output-start", payload: identity });
    try {
      const value = await this.expressions.evaluate(output.expression, this.wf, output.scopes, {
        signal: this.signal,
      });
      throwIfAborted(this.signal);
      if (value === undefined) throw new Error(`Output returned undefined: ${output.expression}`);
      await this.events.publish({
        type: "container-output-end",
        payload: { ...identity, status: "succeeded", duration: Date.now() - started, value },
      });
      this.pendingOutputs.set(instance.instanceId, {
        path: execution.definitionPath,
        value,
        execution,
        instance,
      });
      return value;
    } catch (error) {
      const status = isCancelled(error) ? "cancelled" : "failed";
      await this.events.publish({
        type: "container-output-end",
        payload: {
          ...identity,
          status,
          duration: Date.now() - started,
          message: asError(error).message,
        },
      });
      throw error;
    }
  }

  private async finishPreparedInstance(
    execution: ContainerExecution,
    instance: ContainerInstance,
    outcome: ExecutionOutcome,
    message?: string,
  ): Promise<void> {
    if (instance.state !== "closed") {
      await execution.completeInstance(outcome, message, instance.instanceId);
      return;
    }
    if (instance.outcome !== outcome) instance.rejectPrepared(outcome, message);
    await execution.publishInstance(instance, message);
  }

  private async commitPendingOutput(instanceId: string, succeeded: boolean, exported = false, publish = true): Promise<void> {
    const pending = this.pendingOutputs.get(instanceId);
    this.pendingOutputs.delete(instanceId);
    this.evaluatedOutputs.delete(instanceId);
    if (!pending || !succeeded) return;
    if (publish && pending.path !== "/") {
      if (exported) this.wf.recordExportedReturn(pending.path, pending.value);
      else this.wf.recordReturn(pending.path, pending.value);
    }
    await this.events.publish({
      type: "container-return",
      payload: {
        definitionPath: pending.execution.definitionPath,
        containerExecutionId: pending.execution.executionId,
        containerInstanceId: pending.instance.instanceId,
        ...(pending.execution.parent ? { parentExecutionId: pending.execution.parent.executionId } : {}),
        ...(pending.instance.parentInstanceId ? { parentInstanceId: pending.instance.parentInstanceId } : {}),
        value: pending.value,
      },
    });
  }

  private releaseInstanceState(instanceId: string): void {
    this.pendingOutputs.delete(instanceId);
    this.evaluatedOutputs.delete(instanceId);
  }

  private unbindPath(path: string): void {
    const binding = this.bindings.get(path);
    if (!binding) return;
    this.bindings.delete(path);
    this.wf.unbindTrigger(binding.token);
  }

  private executionFor(path: string): ContainerExecution | undefined {
    let current = this.lifecycle.current;
    while (current) {
      if (current.definitionPath === path) return current;
      current = current.parent;
    }
    return undefined;
  }

  private async closeActivation(path: string, fallback?: { outcome: ExecutionOutcome; reason: CompletionReason }, executionId?: string): Promise<void> {
    this.unbindPath(path);
    const closed = await this.scheduler.close(path, fallback, executionId ?? this.executionFor(path)?.executionId);
    if (closed?.cleanup?.failures.length) {
      this.schedulerCleanup = combineCleanup(this.schedulerCleanup, closed.cleanup);
      this.executionFor(path)?.absorbCleanup(closed.cleanup);
    }
  }

  async recordExit(stop: string, leave: boolean, value: unknown, scopes: readonly string[]): Promise<void> {
    await this.events.publish({
      type: "exit",
      nodeId: this.current?.nodeId,
      visitId: this.current?.visitId,
      payload: { scope: loggedScope(scopes), stop, leave, value },
    });
  }

  private async runNodeInContainer(call: NodeCall, body: () => Promise<void>): Promise<void> {
    if (this.lifecycle.current) await this.lifecycle.sync(call.scopes);
    return runNode(this, call, body);
  }
}

function ancestorKept(path: string, scopes: readonly string[]): boolean {
  if (scopes.length === 0) return path === "/";
  for (let index = 0; index < scopes.length; index += 1) {
    if (`/${scopes.slice(0, index + 1).join("/")}` === path) return true;
  }
  return false;
}

function classifyInstanceError(
  error: unknown,
  priorTimeout: unknown,
  signal: AbortSignal,
): { outcome: ExecutionOutcome; reason: CompletionReason; error: unknown } {
  if (isTimeout(error) || isTimeout(priorTimeout)) {
    return { outcome: "timed-out", reason: "timeout", error: isTimeout(error) ? error : priorTimeout };
  }
  if (isCancelled(error)) return { outcome: "cancelled", reason: "cancelled", error };
  if (error != null) return { outcome: "failed", reason: "body", error };
  if (signal.aborted) {
    const outcome = isTimeout(signal.reason) ? "timed-out" : "cancelled";
    return { outcome, reason: outcome === "timed-out" ? "timeout" : "cancelled", error };
  }
  return { outcome: "failed", reason: "body", error };
}
