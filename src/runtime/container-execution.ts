import { newContainerExecutionId, newContainerInstanceId } from "../events/identity.js";
import type { EventPublisher } from "../events/publisher.js";
import { CancelledError, asError, isCancelled, isTimeout } from "./errors.js";
import { assertTransition, type ExecutionOutcome, type LifecycleState } from "./lifecycle-state.js";
import {
  ResourceBag,
  cleanupMessage,
  combineCleanup,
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
  if (signal?.aborted || isCancelled(error)) return "cancelled";
  if (isTimeout(error)) return "timed-out";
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

function resolveOutcome(
  requested: ExecutionOutcome,
  current: ExecutionOutcome | undefined,
  aborted: boolean,
): ExecutionOutcome {
  if (current) return current;
  if (requested === "succeeded" && aborted) return "cancelled";
  return requested;
}

function joinMessages(...parts: Array<string | undefined>): string | undefined {
  const message = parts.filter(Boolean).join("; ");
  return message || undefined;
}

export class ContainerInstance {
  readonly instanceId: string;
  readonly executionId: string;
  readonly parentInstanceId?: string;
  readonly definitionPath: string;
  readonly startedAt: string;
  endedAt?: string;
  private current: LifecycleState = "created";
  private terminal?: ExecutionOutcome;
  private lastCleanup: CleanupResult = { failures: [] };
  private readonly controller = new AbortController();
  private readonly unlink: () => void;
  private readonly resources = new ResourceBag();
  private closing: Promise<CleanupResult> | undefined;

  constructor(input: {
    executionId: string;
    definitionPath: string;
    parentInstanceId?: string;
    parentSignals?: readonly (AbortSignal | undefined)[];
  }) {
    this.instanceId = newContainerInstanceId();
    this.executionId = input.executionId;
    this.definitionPath = input.definitionPath;
    this.parentInstanceId = input.parentInstanceId;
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
    if (this.closing) return this.closing;
    this.closing = this.finish(outcome, message);
    return this.closing;
  }

  private async finish(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.current === "closed") return this.lastCleanup;
    if (this.current === "created" || this.current === "running") {
      assertTransition(this.current, "closing", `Container instance '${this.instanceId}'`);
    }
    this.current = "closing";
    this.terminal = resolveOutcome(outcome, this.terminal, this.signal.aborted);
    if (this.terminal !== "succeeded") this.cancel(message);
    const cleanup = await this.resources.close();
    this.lastCleanup = cleanup;
    if (cleanup.failures.length > 0 && this.terminal === "succeeded") this.terminal = "failed";
    this.endedAt = now();
    assertTransition(this.current, "closed", `Container instance '${this.instanceId}'`);
    this.current = "closed";
    return cleanup;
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
  private current: LifecycleState = "created";
  private terminal?: ExecutionOutcome;
  private lastCleanup: CleanupResult = { failures: [] };
  private readonly controller = new AbortController();
  private readonly unlink: () => void;
  private readonly resources = new ResourceBag();
  private closing: Promise<CleanupResult> | undefined;
  private started = false;
  private instanceEnded = false;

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
    if (this.parent?.currentInstance && (this.parent.currentInstance.state !== "running" || this.parent.currentInstance.signal.aborted)) {
      throw new Error(`Child execution '${this.definitionPath}' requires a running parent instance`);
    }
    if (this.currentInstance && this.currentInstance.state !== "closed") {
      throw new Error(`Container execution '${this.executionId}' already has a running instance`);
    }
    const instance = new ContainerInstance({
      executionId: this.executionId,
      definitionPath: this.definitionPath,
      parentInstanceId: this.parentInstanceId,
      parentSignals: [this.signal, this.parent?.currentInstance?.signal],
    });
    instance.start();
    this.instances.push(instance);
    this.currentInstance = instance;
    await this.events.publish({
      type: "container-instance-start",
      payload: this.instancePayload(instance),
    });
    return instance;
  }

  cancel(): void {
    if (!this.controller.signal.aborted) this.controller.abort(new CancelledError());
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
    const parentInstance = this.parent.currentInstance;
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
    const aborted = this.signal.aborted || Boolean(this.currentInstance?.signal.aborted);
    this.terminal = resolveOutcome(outcome, this.terminal, aborted);
    if (this.terminal !== "succeeded") this.cancel();

    const childResults: CleanupResult[] = [];
    for (const child of [...this.children].reverse()) {
      childResults.push(
        child.state === "closed"
          ? child.cleanup
          : await child.close(this.terminal === "succeeded" ? "succeeded" : this.terminal, message),
      );
    }

    const instance = this.currentInstance;
    const instanceWasOpen = Boolean(instance && instance.state !== "closed");
    let instanceCleanup: CleanupResult = { failures: [] };
    if (instance) {
      instanceCleanup = instance.state === "closed" ? instance.cleanup : await instance.close(this.terminal, message);
      if (instance.outcome && instance.outcome !== "succeeded" && this.terminal === "succeeded") {
        this.terminal = instance.outcome;
      }
    }

    const owned = await this.resources.close();
    const cleanup = combineCleanup(...childResults, instanceCleanup, owned);
    this.lastCleanup = cleanup;
    const cleanupError = cleanupMessage(cleanup);
    if (cleanup.failures.length > 0 && this.terminal === "succeeded") this.terminal = "failed";
    if (instance && instanceWasOpen && !this.instanceEnded) {
      this.instanceEnded = true;
      await this.events.publish({
        type: "container-instance-end",
        payload: {
          ...this.instancePayload(instance),
          outcome: instance.outcome ?? this.terminal ?? "failed",
          duration: Date.now() - Date.parse(instance.startedAt),
          ...(joinMessages(message, cleanupMessage(instanceCleanup))
            ? { message: joinMessages(message, cleanupMessage(instanceCleanup)) }
            : {}),
        },
      });
    }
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

export class ContainerLifecycle {
  private root: ContainerExecution | undefined;
  private readonly stack: ContainerExecution[] = [];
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
    return this.stack.at(-1);
  }

  get outcome(): ExecutionOutcome | undefined {
    return this.root?.outcome;
  }

  currentSignal(): AbortSignal | undefined {
    return this.current?.currentInstance?.signal ?? this.current?.signal ?? this.runSignal;
  }

  ownRoot(resource: Omit<LifecycleResource, "ownership">): void {
    this.assertOpenable();
    if (!this.root || this.root.state === "closed") throw new Error("Root container execution is not open");
    this.root.own(resource);
    if (resource.name === "worker-manager") {
      this.workerCloser = async () => {
        await resource.close();
      };
    }
  }

  beginWorkerClose(): void {
    if (!this.workerCloser || this.workerClose) return;
    this.workerClose = this.workerCloser().then(() => undefined, () => undefined);
  }

  async openRoot(): Promise<ContainerExecution> {
    this.assertOpenable();
    if (this.root && this.root.state !== "closed") return this.root;
    if (this.opening) return this.opening;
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
    if (parent.signal.aborted || parent.currentInstance?.signal.aborted || this.runSignal?.aborted) {
      throw new CancelledError();
    }
    if (parent.state !== "running" || parent.currentInstance?.state !== "running") {
      throw new Error(`Cannot enter '${path}' because parent '${parent.definitionPath}' is '${parent.state}'`);
    }
    const execution = new ContainerExecution(this.events, {
      definitionPath: path,
      parent,
      parentInstanceId: parent.currentInstance?.instanceId,
      parentSignals: [parent.signal, parent.currentInstance?.signal, this.runSignal],
    });
    parent.children.push(execution);
    try {
      await execution.start();
      await execution.startInstance();
    } catch (error) {
      await execution.close(outcomeFromError(error, parent.currentInstance?.signal ?? parent.signal), asError(error).message);
      throw error;
    }
    this.stack.push(execution);
    return execution;
  }

  async leave(path: string, outcome: ExecutionOutcome = "succeeded", message?: string): Promise<CleanupResult> {
    const current = this.current;
    if (!current || current.definitionPath !== path) {
      throw new Error(`Cannot leave container '${path}' because the current container is '${current?.definitionPath ?? "none"}'`);
    }
    if (this.stack.length === 1) {
      return this.finish(outcome, message);
    }
    const cleanup = await current.close(outcome, message);
    this.stack.pop();
    throwIfCleanupFailed(cleanup);
    return cleanup;
  }

  async sync(scopes: readonly string[]): Promise<void> {
    this.assertOpenable();
    if (!this.root) await this.openRoot();
    const desired = ancestorPaths(scopes);
    while (this.stack.length > desired.length) {
      const current = this.current;
      if (!current) break;
      await this.leave(current.definitionPath);
    }
    for (let index = 0; index < this.stack.length; index += 1) {
      if (this.stack[index]?.definitionPath !== desired[index]) {
        while (this.stack.length > index) {
          const current = this.current;
          if (!current) break;
          await this.leave(current.definitionPath);
        }
        break;
      }
    }
    while (this.stack.length < desired.length) {
      await this.enter(desired[this.stack.length] ?? "/");
    }
  }

  cancel(): void {
    this.root?.cancel();
    this.beginWorkerClose();
  }

  finish(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.finishing) return this.finishing;
    this.finished = true;
    this.finishing = this.closeAll(outcome, message);
    return this.finishing;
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
      await execution.startInstance();
    } catch (error) {
      await execution.close(outcomeFromError(error, this.runSignal), asError(error).message);
      throw error;
    }
    this.stack.push(execution);
    return execution;
  }

  private async closeAll(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    const aborted = Boolean(
      this.runSignal?.aborted || this.root?.signal.aborted || this.root?.currentInstance?.signal.aborted,
    );
    const decided = resolveOutcome(outcome, this.root?.outcome, aborted);
    const results: CleanupResult[] = [];
    while (this.stack.length > 1) {
      const current = this.current;
      if (!current) break;
      results.push(await current.close(decided, message));
      this.stack.pop();
    }
    if (this.root && this.root.state !== "closed") {
      results.push(await this.root.close(decided, message));
    } else if (this.root) {
      results.push(this.root.cleanup);
    }
    this.stack.length = 0;
    return combineCleanup(...results);
  }
}

export { cleanupMessage, throwIfCleanupFailed };
