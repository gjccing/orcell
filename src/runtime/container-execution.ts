import { AsyncLocalStorage } from "node:async_hooks";
import { newContainerExecutionId, newContainerInstanceId } from "../events/identity.js";
import type { EventPublisher } from "../events/publisher.js";
import { CancelledError, asError, isCancelled, isTimeout } from "./errors.js";
import { assertTransition, type ExecutionOutcome, type LifecycleState } from "./lifecycle-state.js";
import {
  ResourceBag,
  cleanupMessage,
  combineCleanup,
  onceClose,
  throwIfCleanupFailed,
  type CleanupResult,
  type LifecycleResource,
} from "./resources.js";

export type { ExecutionOutcome, LifecycleState };

export function containerPath(scopes: readonly string[]): string {
  return scopes.length === 0 ? "/" : `/${scopes.join("/")}`;
}

export function ancestorPaths(scopes: readonly string[]): string[] {
  const paths = ["/"];
  for (let index = 0; index < scopes.length; index += 1) {
    paths.push(`/${scopes.slice(0, index + 1).join("/")}`);
  }
  return paths;
}

export function outcomeFromError(error: unknown, signal?: AbortSignal): ExecutionOutcome {
  if (isCancelled(error)) return "cancelled";
  if (isTimeout(error)) return "timed-out";
  if (error != null) return "failed";
  if (signal?.aborted) return isTimeout(signal.reason) ? "timed-out" : "cancelled";
  return "failed";
}

function now(): string {
  return new Date().toISOString();
}

function linkAbort(parents: readonly (AbortSignal | undefined)[], child: AbortController): () => void {
  const unlinks = parents.flatMap((parent) => {
    if (!parent) return [];
    if (parent.aborted) {
      if (!child.signal.aborted) child.abort(parent.reason);
      return [() => undefined];
    }
    const onAbort = () => {
      if (!child.signal.aborted) child.abort(parent.reason);
    };
    parent.addEventListener("abort", onAbort);
    return [() => parent.removeEventListener("abort", onAbort)];
  });
  return () => {
    for (const unlink of unlinks) unlink();
  };
}

/**
 * Commit a terminal outcome after cleanup.
 * Failure and timeout stay ahead of later cancellation.
 * Cancellation before commit overrides provisional success.
 * Cleanup failure overrides provisional success and does not replace failure, timeout, or cancellation.
 */
function commitOutcome(
  requested: ExecutionOutcome,
  committed: ExecutionOutcome | undefined,
  aborted: boolean,
  cleanupFailed: boolean,
  inherited?: ExecutionOutcome,
): ExecutionOutcome {
  if (committed) return committed;
  let outcome = requested;
  if (outcome === "succeeded" && inherited && inherited !== "succeeded") outcome = inherited;
  if (outcome === "succeeded" && aborted) outcome = "cancelled";
  if (outcome === "succeeded" && cleanupFailed) outcome = "failed";
  return outcome;
}

function joinMessages(...parts: Array<string | undefined>): string | undefined {
  const message = parts.filter(Boolean).join("; ");
  return message || undefined;
}

export class ContainerInstance {
  readonly instanceId: string;
  readonly executionId: string;
  readonly parentInstanceId?: string;
  readonly parentExecutionId?: string;
  readonly definitionPath: string;
  readonly startedAt: string;
  endedAt?: string;
  private current: LifecycleState = "created";
  private terminal?: ExecutionOutcome;
  private lastCleanup: CleanupResult = { failures: [] };
  private readonly controller = new AbortController();
  private readonly unlink: () => void;
  private readonly resources = new ResourceBag();
  private readonly events: EventPublisher;
  private closing: Promise<CleanupResult> | undefined;
  private ended = false;

  constructor(input: {
    events: EventPublisher;
    executionId: string;
    definitionPath: string;
    parentInstanceId?: string;
    parentExecutionId?: string;
    parentSignals?: readonly (AbortSignal | undefined)[];
  }) {
    this.events = input.events;
    this.instanceId = newContainerInstanceId();
    this.executionId = input.executionId;
    this.definitionPath = input.definitionPath;
    this.parentInstanceId = input.parentInstanceId;
    this.parentExecutionId = input.parentExecutionId;
    this.startedAt = now();
    this.unlink = linkAbort(input.parentSignals ?? [], this.controller);
    this.resources.own({
      name: "instance-abort-link",
      close: () => this.unlink(),
    });
  }

  get state(): LifecycleState {
    return this.current;
  }

  get outcome(): ExecutionOutcome | undefined {
    return this.terminal;
  }

  get cleanup(): CleanupResult {
    return this.lastCleanup;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  start(): void {
    if (this.current !== "created") {
      throw new Error(`Container instance '${this.instanceId}' cannot restart from '${this.current}'`);
    }
    assertTransition(this.current, "running", `Container instance '${this.instanceId}'`);
    this.current = "running";
  }

  cancel(reason?: unknown): void {
    if (!this.controller.signal.aborted) this.controller.abort(reason ?? new CancelledError());
  }

  own(resource: Omit<LifecycleResource, "ownership">): void {
    this.resources.own(resource);
  }

  close(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.closing) return this.closing.then(async (cleanup) => {
      await this.publishEnd(message);
      return cleanup;
    });
    this.closing = this.finish(outcome, message);
    return this.closing.then(async (cleanup) => {
      await this.publishEnd(message);
      return cleanup;
    });
  }

  prepareClose(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.closing) return this.closing;
    this.closing = this.finish(outcome, message);
    return this.closing;
  }

  rejectPrepared(outcome: ExecutionOutcome, message?: string): void {
    if (this.ended || this.current !== "closed") {
      throw new Error(`Container instance '${this.instanceId}' cannot revise an unpublished outcome`);
    }
    this.terminal = outcome;
    if (message) this.cancel(message);
  }

  publishTerminal(message?: string): Promise<void> {
    return this.publishEnd(message);
  }

  private async finish(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.current === "closed") return this.lastCleanup;
    if (this.current === "created" || this.current === "running") {
      assertTransition(this.current, "closing", `Container instance '${this.instanceId}'`);
    }
    this.current = "closing";
    if (outcome !== "succeeded") this.cancel(message);
    const cleanup = await this.resources.close();
    this.lastCleanup = cleanup;
    this.terminal = commitOutcome(outcome, this.terminal, this.signal.aborted, cleanup.failures.length > 0);
    this.endedAt = now();
    assertTransition(this.current, "closed", `Container instance '${this.instanceId}'`);
    this.current = "closed";
    return cleanup;
  }

  private async publishEnd(message?: string): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    await this.events.publish({
      type: "container-instance-end",
      payload: {
        definitionPath: this.definitionPath,
        containerExecutionId: this.executionId,
        containerInstanceId: this.instanceId,
        ...(this.parentInstanceId ? { parentInstanceId: this.parentInstanceId } : {}),
        ...(this.parentExecutionId ? { parentExecutionId: this.parentExecutionId } : {}),
        outcome: this.terminal ?? "failed",
        duration: Date.now() - Date.parse(this.startedAt),
        ...(joinMessages(message, cleanupMessage(this.lastCleanup))
          ? { message: joinMessages(message, cleanupMessage(this.lastCleanup)) }
          : {}),
      },
    });
  }
}

export class ContainerExecution {
  readonly executionId: string;
  readonly definitionPath: string;
  readonly parent?: ContainerExecution;
  readonly parentInstanceId?: string;
  readonly children: ContainerExecution[] = [];
  readonly instances: ContainerInstance[] = [];
  readonly startedAt: string;
  endedAt?: string;
  currentInstance?: ContainerInstance;
  readonly activeInstances = new Map<string, ContainerInstance>();
  lastInstance?: Pick<ContainerInstance, "instanceId" | "outcome" | "startedAt" | "endedAt">;
  instanceCount = 0;
  allowConcurrentInstances = false;
  exitAll = false;
  private current: LifecycleState = "created";
  private terminal?: ExecutionOutcome;
  private lastCleanup: CleanupResult = { failures: [] };
  private absorbedCleanup: CleanupResult = { failures: [] };
  private readonly controller = new AbortController();
  private readonly unlink: () => void;
  private readonly resources = new ResourceBag();
  private closing: Promise<CleanupResult> | undefined;
  private started = false;

  constructor(
    readonly events: EventPublisher,
    input: {
      definitionPath: string;
      parent?: ContainerExecution;
      parentInstanceId?: string;
      parentSignals?: readonly (AbortSignal | undefined)[];
    },
  ) {
    this.executionId = newContainerExecutionId();
    this.definitionPath = input.definitionPath;
    this.parent = input.parent;
    this.parentInstanceId = input.parentInstanceId;
    this.startedAt = now();
    this.unlink = linkAbort(
      input.parentSignals ?? [input.parent?.signal, input.parent?.currentInstance?.signal],
      this.controller,
    );
    this.resources.own({
      name: "execution-abort-link",
      close: () => this.unlink(),
    });
  }

  get state(): LifecycleState {
    return this.current;
  }

  get outcome(): ExecutionOutcome | undefined {
    return this.terminal;
  }

  get cleanup(): CleanupResult {
    return this.lastCleanup;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  own(resource: Omit<LifecycleResource, "ownership">): void {
    this.resources.own(resource);
  }

  borrow(resource: Omit<LifecycleResource, "ownership">): void {
    this.resources.borrow(resource);
  }

  async start(): Promise<void> {
    this.assertParentAcceptsChild();
    if (this.signal.aborted) throw new CancelledError();
    assertTransition(this.current, "running", `Container execution '${this.executionId}'`);
    this.current = "running";
    this.started = true;
    await this.events.publish({
      type: "container-execution-start",
      payload: this.executionPayload(),
    });
  }

  async startInstance(): Promise<ContainerInstance> {
    if (this.current !== "running") {
      throw new Error(`Container execution '${this.executionId}' cannot start an instance from '${this.current}'`);
    }
    if (this.signal.aborted) throw new CancelledError();
    const parentRunning = this.parent?.runningInstance();
    if (parentRunning && (parentRunning.state !== "running" || parentRunning.signal.aborted)) {
      throw new Error(`Child execution '${this.definitionPath}' requires a running parent instance`);
    }
    const running = this.runningInstance();
    if (running && running.state !== "closed" && !this.allowConcurrentInstances) {
      throw new Error(`Container execution '${this.executionId}' already has a running instance`);
    }
    const parentInstance = parentInstanceOf(this.parent);
    const instance = new ContainerInstance({
      events: this.events,
      executionId: this.executionId,
      definitionPath: this.definitionPath,
      parentInstanceId: parentInstance?.instanceId ?? this.parentInstanceId,
      parentExecutionId: this.parent?.executionId,
      parentSignals: [this.signal, parentInstance?.signal],
    });
    instance.start();
    this.instances.push(instance);
    this.activeInstances.set(instance.instanceId, instance);
    this.currentInstance = instance;
    this.instanceCount += 1;
    await this.events.publish({
      type: "container-instance-start",
      payload: this.instancePayload(instance),
    });
    return instance;
  }

  async completeInstance(outcome: ExecutionOutcome, message?: string, instanceId?: string): Promise<void> {
    const instance = instanceId ? this.activeInstances.get(instanceId) ?? this.currentInstance : this.runningInstance();
    if (!instance || instance.state === "closed") return;
    await instance.close(outcome, message);
    this.releaseClosedInstance(instance);
  }

  async prepareInstance(outcome: ExecutionOutcome, message?: string, instanceId?: string): Promise<ContainerInstance | undefined> {
    const instance = instanceId ? this.activeInstances.get(instanceId) ?? this.currentInstance : this.runningInstance();
    if (!instance || instance.state === "closed") return instance;
    await instance.prepareClose(outcome, message);
    return instance;
  }

  async publishInstance(instance: ContainerInstance, message?: string): Promise<void> {
    await instance.publishTerminal(message);
    this.releaseClosedInstance(instance);
  }

  runningInstance(): ContainerInstance | undefined {
    const framed = lifecycleScope.getStore();
    if (framed?.instance && framed.executionId === this.executionId) return framed.instance;
    return this.currentInstance;
  }

  absorbCleanup(result: CleanupResult): void {
    this.absorbedCleanup = combineCleanup(this.absorbedCleanup, result);
  }

  releaseClosedChild(child: ContainerExecution): void {
    this.absorbCleanup(child.cleanup);
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
  }

  private releaseClosedInstance(instance: ContainerInstance): void {
    this.lastInstance = {
      instanceId: instance.instanceId,
      outcome: instance.outcome,
      startedAt: instance.startedAt,
      endedAt: instance.endedAt,
    };
    this.activeInstances.delete(instance.instanceId);
    if (this.currentInstance === instance && this.activeInstances.size > 0) {
      this.currentInstance = [...this.activeInstances.values()].at(-1);
    }
    const index = this.instances.indexOf(instance);
    if (index >= 0 && instance.state === "closed") this.instances.splice(index, 1);
  }

  cancel(): void {
    if (!this.controller.signal.aborted) this.controller.abort(new CancelledError());
    for (const instance of this.activeInstances.values()) instance.cancel();
    this.currentInstance?.cancel();
    for (const child of this.children) child.cancel();
  }

  close(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.closing) return this.closing;
    this.closing = this.finish(outcome, message);
    return this.closing;
  }

  private assertParentAcceptsChild(): void {
    if (!this.parent) return;
    const parentInstance = parentInstanceOf(this.parent);
    if (this.parent.state !== "running" || this.parent.signal.aborted) {
      throw new Error(`Child execution '${this.definitionPath}' requires a running parent`);
    }
    if (!parentInstance || parentInstance.state !== "running" || parentInstance.signal.aborted) {
      throw new Error(`Child execution '${this.definitionPath}' requires a running parent instance`);
    }
  }

  private executionPayload(): {
    definitionPath: string;
    containerExecutionId: string;
    parentExecutionId?: string;
    parentInstanceId?: string;
  } {
    return {
      definitionPath: this.definitionPath,
      containerExecutionId: this.executionId,
      ...(this.parent ? { parentExecutionId: this.parent.executionId } : {}),
      ...(this.parentInstanceId ? { parentInstanceId: this.parentInstanceId } : {}),
    };
  }

  private instancePayload(instance: ContainerInstance): {
    definitionPath: string;
    containerExecutionId: string;
    containerInstanceId: string;
    parentExecutionId?: string;
    parentInstanceId?: string;
  } {
    return {
      definitionPath: this.definitionPath,
      containerExecutionId: this.executionId,
      containerInstanceId: instance.instanceId,
      ...(instance.parentInstanceId ? { parentInstanceId: instance.parentInstanceId } : {}),
      ...(this.parent ? { parentExecutionId: this.parent.executionId } : {}),
    };
  }

  private async finish(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.current === "closed") return this.lastCleanup;
    if (this.current === "created" || this.current === "running") {
      if (this.current === "running" && outcome === "succeeded" && this.children.some((child) => child.state !== "closed")) {
        outcome = "failed";
        message = message ?? `Container '${this.definitionPath}' closed while a child execution was still open`;
      }
      assertTransition(this.current, "closing", `Container execution '${this.executionId}'`);
      this.current = "closing";
    }
    if (outcome !== "succeeded") this.cancel();

    const childResults: CleanupResult[] = [];
    for (const child of [...this.children].reverse()) {
      if (child.state === "closed") {
        childResults.push(child.cleanup);
        continue;
      }
      const childOutcome = outcome === "succeeded" ? "succeeded" : outcome;
      childResults.push(await child.close(childOutcome, message));
    }

    const openInstances = [...this.activeInstances.values()];
    if (this.currentInstance && !openInstances.includes(this.currentInstance)) openInstances.push(this.currentInstance);
    const instanceResults: CleanupResult[] = [];
    for (const instance of openInstances) {
      if (instance.state === "closed") {
        await instance.publishTerminal(message);
        instanceResults.push(instance.cleanup);
      } else {
        instanceResults.push(await instance.close(outcome, message));
      }
    }
    const instanceCleanup = combineCleanup(...instanceResults);
    const instance = openInstances.at(-1);

    const owned = await this.resources.close();
    const cleanup = combineCleanup(this.absorbedCleanup, ...childResults, instanceCleanup, owned);
    this.lastCleanup = cleanup;
    for (const open of openInstances) this.releaseClosedInstance(open);
    const aborted = this.signal.aborted || (!this.exitAll && Boolean(instance?.signal.aborted));
    this.terminal = commitOutcome(
      outcome,
      this.terminal,
      aborted,
      cleanup.failures.length > 0,
      this.exitAll && instance?.outcome === "cancelled" ? "succeeded" : instance?.outcome,
    );
    const cleanupError = cleanupMessage(cleanup);
    if (this.started) {
      await this.events.publish({
        type: "container-execution-end",
        payload: {
          ...this.executionPayload(),
          outcome: this.terminal ?? "failed",
          duration: Date.now() - Date.parse(this.startedAt),
          ...(joinMessages(message, cleanupError) ? { message: joinMessages(message, cleanupError) } : {}),
        },
      });
    }
    this.endedAt = now();
    assertTransition(this.current, "closed", `Container execution '${this.executionId}'`);
    this.current = "closed";
    return cleanup;
  }
}

export interface BranchLifecycleScope {
  branchId: string;
  stack: ContainerExecution[];
}

interface LifecycleScope {
  stack: ContainerExecution[];
  branchId?: string;
  executionId?: string;
  instance?: ContainerInstance;
}

const lifecycleScope = new AsyncLocalStorage<LifecycleScope>();

export interface InstanceLifecycleScope {
  executionId: string;
  instance: ContainerInstance;
  stack: ContainerExecution[];
}

export function runWithBranchLifecycle<T>(scope: BranchLifecycleScope, body: () => Promise<T>): Promise<T> {
  const parent = lifecycleScope.getStore();
  return lifecycleScope.run({
    stack: scope.stack,
    branchId: scope.branchId,
    ...(parent?.instance ? { instance: parent.instance, executionId: parent.executionId } : {}),
  }, body);
}

export function runWithInstanceLifecycle<T>(scope: InstanceLifecycleScope, body: () => Promise<T>): Promise<T> {
  return lifecycleScope.run({
    stack: scope.stack,
    executionId: scope.executionId,
    instance: scope.instance,
  }, body);
}

function parentInstanceOf(parent: ContainerExecution | undefined): ContainerInstance | undefined {
  if (!parent) return undefined;
  return parent.runningInstance();
}

export class ContainerLifecycle {
  private root: ContainerExecution | undefined;
  private readonly stack: ContainerExecution[] = [];
  private readonly branchStacks = new Set<ContainerExecution[]>();
  private readonly instanceStacks = new Set<ContainerExecution[]>();
  private finishing: Promise<CleanupResult> | undefined;
  private opening: Promise<ContainerExecution> | undefined;
  private finished = false;
  private workerCloser: (() => Promise<void>) | undefined;
  private workerClose: Promise<void> | undefined;

  constructor(
    private readonly events: EventPublisher,
    private readonly runSignal?: AbortSignal,
  ) {}

  get current(): ContainerExecution | undefined {
    return this.activeStack().at(-1);
  }

  openPaths(): string[] {
    return this.activeStack().map((execution) => execution.definitionPath);
  }

  snapshotStack(): ContainerExecution[] {
    return [...this.activeStack()];
  }

  createBranchStack(): ContainerExecution[] {
    const stack = [...this.activeStack()];
    this.branchStacks.add(stack);
    return stack;
  }

  releaseBranchStack(stack: ContainerExecution[]): void {
    this.branchStacks.delete(stack);
  }

  createInstanceStack(): ContainerExecution[] {
    const stack = [...this.activeStack()];
    this.instanceStacks.add(stack);
    return stack;
  }

  releaseInstanceStack(stack: ContainerExecution[]): void {
    this.instanceStacks.delete(stack);
  }

  private activeStack(): ContainerExecution[] {
    return lifecycleScope.getStore()?.stack ?? this.stack;
  }

  get outcome(): ExecutionOutcome | undefined {
    return this.root?.outcome;
  }

  currentSignal(): AbortSignal | undefined {
    return this.current?.runningInstance()?.signal ?? this.current?.signal ?? this.runSignal;
  }

  ownRoot(resource: Omit<LifecycleResource, "ownership">): void {
    this.assertOpenable();
    if (!this.root || this.root.state === "closed") throw new Error("Root container execution is not open");
    if (resource.name === "worker-manager") {
      const close = onceClose(() => resource.close());
      this.workerCloser = close;
      this.root.own({ name: resource.name, close });
      return;
    }
    this.root.own(resource);
  }

  beginWorkerClose(): void {
    if (!this.workerCloser || this.workerClose) return;
    this.workerClose = this.workerCloser();
    void this.workerClose.catch(() => undefined);
  }

  async openRoot(): Promise<ContainerExecution> {
    this.assertOpenable();
    if (this.opening) return this.opening;
    if (this.readyRoot()) return this.root!;
    this.opening = this.startRoot();
    try {
      return await this.opening;
    } finally {
      this.opening = undefined;
    }
  }

  async enter(path: string): Promise<ContainerExecution> {
    this.assertOpenable();
    const parent = this.current;
    if (!parent) throw new Error("Cannot enter a nested container before the root execution starts");
    const parentInstance = parent.runningInstance();
    if (parent.signal.aborted || parentInstance?.signal.aborted || this.runSignal?.aborted) {
      throw new CancelledError();
    }
    if (parent.state !== "running" || parentInstance?.state !== "running") {
      throw new Error(`Cannot enter '${path}' because parent '${parent.definitionPath}' is '${parent.state}'`);
    }
    const execution = new ContainerExecution(this.events, {
      definitionPath: path,
      parent,
      parentInstanceId: parentInstance?.instanceId,
      parentSignals: [parent.signal, parentInstance?.signal, this.runSignal],
    });
    parent.children.push(execution);
    try {
      await execution.start();
    } catch (error) {
      await execution.close(outcomeFromError(error, parentInstance?.signal ?? parent.signal), asError(error).message);
      throw error;
    }
    this.activeStack().push(execution);
    return execution;
  }

  async leave(path: string, outcome: ExecutionOutcome = "succeeded", message?: string): Promise<CleanupResult> {
    const current = this.current;
    if (!current || current.definitionPath !== path) {
      throw new Error(`Cannot leave container '${path}' because the current container is '${current?.definitionPath ?? "none"}'`);
    }
    if (this.activeStack().length === 1) {
      return this.finish(outcome, message);
    }
    const cleanup = await current.close(outcome, message);
    this.activeStack().pop();
    current.parent?.releaseClosedChild(current);
    throwIfCleanupFailed(cleanup);
    return cleanup;
  }

  async sync(scopes: readonly string[]): Promise<void> {
    this.assertOpenable();
    if (!this.readyRoot()) await this.openRoot();
    const desired = ancestorPaths(scopes);
    const stack = this.activeStack();
    while (stack.length > desired.length) {
      const current = this.current;
      if (!current) break;
      await this.leave(current.definitionPath);
    }
    for (let index = 0; index < stack.length; index += 1) {
      if (stack[index]?.definitionPath !== desired[index]) {
        while (stack.length > index) {
          const current = this.current;
          if (!current) break;
          await this.leave(current.definitionPath);
        }
        break;
      }
    }
    while (stack.length < desired.length) {
      await this.enter(desired[stack.length] ?? "/");
    }
  }

  cancel(): void {
    this.root?.cancel();
    this.beginWorkerClose();
  }

  finish(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.finishing) return this.finishing;
    this.finished = true;
    this.finishing = this.closeAfterOpen(outcome, message);
    return this.finishing;
  }

  private readyRoot(): boolean {
    return Boolean(this.root && this.root.state !== "closed" && this.stack[0] === this.root);
  }

  retainedInstanceCount(): number {
    const visit = (execution: ContainerExecution | undefined): number => {
      if (!execution) return 0;
      return execution.instances.length + execution.children.reduce((sum, child) => sum + visit(child), 0);
    };
    return visit(this.root);
  }

  retainedChildCount(): number {
    const visit = (execution: ContainerExecution | undefined): number => {
      if (!execution) return 0;
      return execution.children.length + execution.children.reduce((sum, child) => sum + visit(child), 0);
    };
    return visit(this.root);
  }

  private assertOpenable(): void {
    if (this.finished || this.finishing || this.root?.state === "closed") {
      throw new Error("Root lifecycle is already finished");
    }
  }

  private async startRoot(): Promise<ContainerExecution> {
    if (this.runSignal?.aborted) throw new CancelledError();
    const execution = new ContainerExecution(this.events, {
      definitionPath: "/",
      parentSignals: [this.runSignal],
    });
    this.root = execution;
    try {
      await execution.start();
    } catch (error) {
      await execution.close(outcomeFromError(error, this.runSignal), asError(error).message);
      throw error;
    }
    this.stack.push(execution);
    return execution;
  }

  private async closeAfterOpen(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.opening) {
      try {
        await this.opening;
      } catch {
        /* startRoot already closed a failed initialization. */
      }
    }
    return this.closeAll(outcome, message);
  }

  private async closeAll(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    const aborted = Boolean(
      this.runSignal?.aborted || this.root?.signal.aborted || (!this.root?.exitAll && this.root?.currentInstance?.signal.aborted),
    );
    const decided = outcome === "succeeded" && aborted ? "cancelled" : outcome;
    for (const stack of [...this.branchStacks, ...this.instanceStacks]) {
      while (stack.length > this.stack.length) {
        const current = stack.at(-1);
        if (!current) break;
        await current.close(decided, message);
        stack.pop();
        current.parent?.releaseClosedChild(current);
      }
    }
    this.branchStacks.clear();
    this.instanceStacks.clear();
    while (this.stack.length > 1) {
      const current = this.stack.at(-1);
      if (!current) break;
      await current.close(decided, message);
      this.stack.pop();
      current.parent?.releaseClosedChild(current);
    }
    if (this.root && this.root.state !== "closed") {
      await this.root.close(decided, message);
    }
    this.stack.length = 0;
    return this.root?.cleanup ?? { failures: [] };
  }
}

export { cleanupMessage, throwIfCleanupFailed };
