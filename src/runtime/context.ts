import type { TriggerEvent } from "../triggers/types.js";
import { cloneTriggerEvent } from "../triggers/types.js";
import { readState, writableStateKey } from "./path.js";

interface ScopeNode {
  state: Record<string, unknown>;
  children: Map<string, ScopeNode>;
}

interface ContextFrame {
  inputs: Record<string, unknown>;
  returns: Record<string, unknown[]>;
  isolation: string[];
}

function chain(root: ScopeNode, scopes: readonly string[]): ScopeNode[] {
  const nodes = [root];
  let current = root;
  for (const name of scopes) {
    let child = current.children.get(name);
    if (!child) {
      child = { state: {}, children: new Map() };
      current.children.set(name, child);
    }
    nodes.push(child);
    current = child;
  }
  return nodes;
}

function current(root: ScopeNode, scopes: readonly string[]): ScopeNode {
  return chain(root, scopes).at(-1) ?? root;
}

function cloneData<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function insideBoundary(scopes: readonly string[], isolation: readonly string[]): boolean {
  return isolation.length <= scopes.length && isolation.every((name, index) => scopes[index] === name);
}

/** The value recorded for an `<input>`. A missing name is undefined. */
export function readInput(inputs: Readonly<Record<string, unknown>>, name: string): unknown {
  if (typeof name !== "string" || name === "") throw new Error("Input name is empty");
  return Object.hasOwn(inputs, name) ? inputs[name] : undefined;
}

/** One command-line argument after the workflow filename. Index 0 is the first. */
export function argumentAt(args: readonly string[], index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0) throw new Error(`Argument index is invalid: ${index}`);
  return args[index];
}

/** `wf` is the root scope. Each `<scope>` is a child scope with its own state. */
export class WorkflowContext {
  constructor(private readonly commandArgs: readonly string[] = []) {}

  private readonly root: ScopeNode = { state: {}, children: new Map() };
  private readonly frames: ContextFrame[] = [{ inputs: {}, returns: {}, isolation: [] }];
  private importing = false;
  private readonly triggerEvents: Array<{ token: symbol; event: TriggerEvent }> = [];

  private frame(): ContextFrame {
    return this.frames.at(-1) ?? this.frames[0]!;
  }

  private visibleFrame(): ContextFrame {
    if (this.importing && this.frames.length > 1) return this.frames.at(-2) ?? this.frame();
    return this.frame();
  }

  get isolation(): readonly string[] {
    return this.visibleFrame().isolation;
  }

  enterIsolation(scopes: readonly string[]): void {
    if (this.importing) throw new Error("Cannot enter an isolation boundary while importing inputs");
    this.clearScopeState(scopes);
    this.frames.push({ inputs: {}, returns: {}, isolation: [...scopes] });
    this.importing = true;
  }

  private clearScopeState(scopes: readonly string[]): void {
    const node = current(this.root, scopes);
    node.state = {};
    node.children.clear();
  }

  sealIsolation(): void {
    if (!this.importing) throw new Error("Cannot seal an isolation boundary that is not importing");
    this.importing = false;
  }

  leaveIsolation(scopes: readonly string[]): void {
    const frame = this.frame();
    if (frame.isolation.length !== scopes.length || frame.isolation.some((name, index) => name !== scopes[index])) {
      throw new Error(`Cannot leave isolation boundary '${scopes.join("/")}'`);
    }
    this.frames.pop();
    this.importing = false;
  }

  getState<T = unknown>(path: string, scopes: readonly string[] = []): T | undefined {
    if (!insideBoundary(scopes, this.isolation)) return undefined;
    const nodes = chain(this.root, scopes);
    const isolation = this.isolation;
    const states = nodes.map((node, index) => (index < isolation.length ? {} : node.state));
    return readState(states, scopes, path) as T | undefined;
  }

  setState(path: string, value: unknown, scopes: readonly string[] = []): void {
    if (!insideBoundary(scopes, this.frame().isolation)) {
      throw new Error(`State path is outside this isolation boundary: ${path}`);
    }
    current(this.root, scopes).state[writableStateKey(path, scopes)] = value;
  }

  getReturn<T = unknown>(name: string): T | undefined {
    return this.visibleFrame().returns[name]?.at(-1) as T | undefined;
  }

  getReturns<T = unknown>(name: string): T[] {
    return [...(this.visibleFrame().returns[name] ?? [])] as T[];
  }

  env(key: string): string | undefined {
    return process.env[key];
  }

  /** The argument at `index`. A missing index is undefined. */
  arg(index: number): string | undefined {
    return argumentAt(this.commandArgs, index);
  }

  /** Every argument after the workflow filename, in order. */
  args(): string[] {
    return [...this.commandArgs];
  }

  /** The value of the named `<input>`. A missing name is undefined. */
  input(name: string): unknown {
    return readInput(this.visibleFrame().inputs, name);
  }

  /** Bind the current container instance trigger event. The stored value is cloned. */
  bindTrigger(event: TriggerEvent): symbol {
    const token = Symbol("trigger-binding");
    this.triggerEvents.push({ token, event: cloneTriggerEvent(event) });
    return token;
  }

  /** Restore the parent instance trigger. A token unbinds only that ownership. */
  unbindTrigger(token?: symbol): void {
    if (token === undefined) {
      this.triggerEvents.pop();
      return;
    }
    if (this.triggerEvents.at(-1)?.token === token) this.triggerEvents.pop();
  }

  triggerDepth(): number {
    return this.triggerEvents.length;
  }

  /** The trigger event for the current container instance. */
  trigger(): TriggerEvent | undefined {
    const event = this.triggerEvents.at(-1)?.event;
    return event ? cloneTriggerEvent(event) : undefined;
  }

  recordInput(name: string, value: unknown): void {
    const frame = this.frame();
    frame.inputs[name] = frame.isolation.length > 0 ? cloneData(value) : value;
  }

  /** Own state of each scope from `wf` to the caller. Index 0 is the root. */
  snapshot(scopes: readonly string[] = []): {
    scopes: string[];
    states: Record<string, unknown>[];
    returns: Record<string, unknown[]>;
    args: string[];
    inputs: Record<string, unknown>;
    trigger?: TriggerEvent;
  } {
    const frame = this.visibleFrame();
    const isolation = frame.isolation;
    const trigger = this.trigger();
    return {
      scopes: [...scopes],
      states: chain(this.root, scopes).map((node, index) => (
        index < isolation.length ? {} : cloneData({ ...node.state })
      )),
      args: [...this.commandArgs],
      inputs: Object.fromEntries(
        Object.entries(frame.inputs).map(([name, value]) => [name, cloneData(value)]),
      ),
      returns: Object.fromEntries(
        Object.entries(frame.returns).map(([name, values]) => [
          name,
          values.map((value) => cloneData(value)),
        ]),
      ),
      ...(trigger ? { trigger } : {}),
    };
  }

  /** Writes land on the scope that ran the cell, so a parent keeps its own values. */
  commit(changes: Record<string, unknown>, scopes: readonly string[] = []): void {
    if (!insideBoundary(scopes, this.frame().isolation)) {
      throw new Error("State commit is outside this isolation boundary");
    }
    if (changes == null || typeof changes !== "object" || Array.isArray(changes)) {
      throw new Error("State commit must be an object");
    }
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(changes)) {
      if (key === "" || key.includes("/")) throw new Error(`State commit has an invalid key '${key}'`);
      next[key] = this.frame().isolation.length > 0 ? cloneData(value) : value;
    }
    Object.assign(current(this.root, scopes).state, next);
  }

  recordReturn(name: string, value: unknown): void {
    const frame = this.frame();
    (frame.returns[name] ??= []).push(frame.isolation.length > 0 ? cloneData(value) : value);
  }

  /** Commit an isolated container output onto the current parent frame. */
  recordExportedReturn(name: string, value: unknown): void {
    (this.frame().returns[name] ??= []).push(cloneData(value));
  }
}
