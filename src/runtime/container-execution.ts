import { newContainerExecutionId, newContainerInstanceId } from "../events/identity.js";
import type { EventPublisher } from "../events/publisher.js";
import { CancelledError, asError, isCancelled, isTimeout } from "./errors.js";
import { assertTransition, type ExecutionOutcome, type LifecycleState } from "./lifecycle-state.js";
import {
  ResourceBag,
  cleanupMessage,
  combineCleanup,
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

function linkAbort(parent: AbortSignal | undefined, child: AbortController): () => void {
  if (!parent) return () => undefined;
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => undefined;
  }
  const onAbort = () => {
    if (!child.signal.aborted) child.abort(parent.reason);
  };
  parent.addEventListener("abort", onAbort);
  return () => parent.removeEventListener("abort", onAbort);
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
  private readonly controller = new AbortController();
  private readonly unlink: () => void;
  private readonly resources = new ResourceBag();
  private closing: Promise<CleanupResult> | undefined;

  constructor(input: {
    executionId: string;
    definitionPath: string;
    parentInstanceId?: string;
    parentSignal?: AbortSignal;
  }) {
    this.instanceId = newContainerInstanceId();
    this.executionId = input.executionId;
    this.definitionPath = input.definitionPath;
    this.parentInstanceId = input.parentInstanceId;
    this.startedAt = now();
    this.unlink = linkAbort(input.parentSignal, this.controller);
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
    if (this.current === "created") {
      assertTransition(this.current, "closing", `Container instance '${this.instanceId}'`);
    } else if (this.current === "running") {
      assertTransition(this.current, "closing", `Container instance '${this.instanceId}'`);
    } else if (this.current === "closed") {
      return { failures: [] };
    }
    this.current = "closing";
    if (this.terminal === undefined) this.terminal = outcome;
    if (outcome === "cancelled" || outcome === "timed-out" || outcome === "failed") {
      this.cancel(message);
    }
    const cleanup = await this.resources.close();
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
      parentSignal?: AbortSignal;
    },
  ) {
    this.executionId = newContainerExecutionId();
    this.definitionPath = input.definitionPath;
    this.parent = input.parent;
    this.parentInstanceId = input.parentInstanceId;
    this.startedAt = now();
    this.unlink = linkAbort(input.parentSignal ?? input.parent?.signal, this.controller);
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
    if (this.parent && (this.parent.state !== "running" || this.parent.signal.aborted)) {
      throw new Error(`Child execution '${this.definitionPath}' requires a running parent`);
    }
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
    if (this.currentInstance && this.currentInstance.state !== "closed") {
      throw new Error(`Container execution '${this.executionId}' already has a running instance`);
    }
    const instance = new ContainerInstance({
      executionId: this.executionId,
      definitionPath: this.definitionPath,
      parentInstanceId: this.parentInstanceId,
      parentSignal: this.signal,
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
    if (this.current === "closed") return { failures: [] };
    if (this.current === "created") {
      assertTransition(this.current, "closing", `Container execution '${this.executionId}'`);
      this.current = "closing";
    } else if (this.current === "running") {
      if (outcome === "succeeded" && this.children.some((child) => child.state !== "closed")) {
        outcome = "failed";
        message = message ?? `Container '${this.definitionPath}' closed while a child execution was still open`;
      }
      assertTransition(this.current, "closing", `Container execution '${this.executionId}'`);
      this.current = "closing";
    }
    if (this.terminal === undefined) this.terminal = outcome;
    if (outcome !== "succeeded") this.cancel();

    const childResults: CleanupResult[] = [];
    for (const child of [...this.children].reverse()) {
      if (child.state !== "closed") {
        childResults.push(await child.close(outcome === "succeeded" ? "cancelled" : outcome, message));
      }
    }

    let instanceCleanup: CleanupResult = { failures: [] };
    const instance = this.currentInstance;
    const instanceStarted = instance?.startedAt;
    if (instance && instance.state !== "closed") {
      instanceCleanup = await instance.close(this.terminal, message);
      await this.events.publish({
        type: "container-instance-end",
        payload: {
          ...this.instancePayload(instance),
          outcome: instance.outcome ?? this.terminal ?? "failed",
          duration: Date.now() - Date.parse(instanceStarted ?? instance.startedAt),
          ...(message ? { message } : {}),
        },
      });
    }

    const owned = await this.resources.close();
    const cleanup = combineCleanup(...childResults, instanceCleanup, owned);
    const cleanupError = cleanupMessage(cleanup);
    if (this.started) {
      await this.events.publish({
        type: "container-execution-end",
        payload: {
          ...this.executionPayload(),
          outcome: cleanup.failures.length > 0 && this.terminal === "succeeded" ? "failed" : (this.terminal ?? "failed"),
          duration: Date.now() - Date.parse(this.startedAt),
          ...(message || cleanupError ? { message: [message, cleanupError].filter(Boolean).join("; ") } : {}),
        },
      });
    }
    if (cleanup.failures.length > 0 && this.terminal === "succeeded") this.terminal = "failed";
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
  private startedAt = 0;

  constructor(
    private readonly events: EventPublisher,
    private readonly runSignal?: AbortSignal,
  ) {}

  get current(): ContainerExecution | undefined {
    return this.stack.at(-1);
  }

  currentSignal(): AbortSignal | undefined {
    return this.current?.currentInstance?.signal ?? this.current?.signal ?? this.runSignal;
  }

  ownRoot(resource: Omit<LifecycleResource, "ownership">): void {
    if (!this.root) throw new Error("Root container execution is not open");
    this.root.own(resource);
  }

  async openRoot(): Promise<ContainerExecution> {
    if (this.root && this.root.state !== "closed") return this.root;
    if (this.runSignal?.aborted) throw new CancelledError();
    this.startedAt = Date.now();
    const execution = new ContainerExecution(this.events, {
      definitionPath: "/",
      parentSignal: this.runSignal,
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

  async enter(path: string): Promise<ContainerExecution> {
    const parent = this.current;
    if (!parent) throw new Error("Cannot enter a nested container before the root execution starts");
    if (parent.signal.aborted || this.runSignal?.aborted) throw new CancelledError();
    if (parent.state !== "running") {
      throw new Error(`Cannot enter '${path}' because parent '${parent.definitionPath}' is '${parent.state}'`);
    }
    const execution = new ContainerExecution(this.events, {
      definitionPath: path,
      parent,
      parentInstanceId: parent.currentInstance?.instanceId,
      parentSignal: parent.signal,
    });
    parent.children.push(execution);
    try {
      await execution.start();
      await execution.startInstance();
    } catch (error) {
      await execution.close(outcomeFromError(error, parent.signal), asError(error).message);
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
    return cleanup;
  }

  async sync(scopes: readonly string[]): Promise<void> {
    if (!this.root || this.root.state === "closed") await this.openRoot();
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
  }

  finish(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    if (this.finishing) return this.finishing;
    this.finishing = this.closeAll(outcome, message);
    return this.finishing;
  }

  private async closeAll(outcome: ExecutionOutcome, message?: string): Promise<CleanupResult> {
    const results: CleanupResult[] = [];
    while (this.stack.length > 1) {
      const current = this.current;
      if (!current) break;
      results.push(await current.close(outcome, message));
      this.stack.pop();
    }
    if (this.root && this.root.state !== "closed") {
      results.push(await this.root.close(outcome, message));
    }
    this.stack.length = 0;
    return combineCleanup(...results);
  }
}
