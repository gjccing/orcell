import type { TriggerEvent } from "../triggers/types.js";
import { cloneTriggerEvent } from "../triggers/types.js";
import { StateConflictError } from "./errors.js";
import { defineOwn } from "../json.js";
import { readState, resolveStatePath, writableStateKey } from "./path.js";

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

function writeAddress(scopes: readonly string[], key: string): string {
  return `${scopes.join("/")}\0${key}`;
}

function copyScope(from: ScopeNode, to: ScopeNode): void {
  to.state = Object.fromEntries(Object.entries(from.state).map(([key, value]) => [key, cloneData(value)]));
  to.children = new Map();
  for (const [name, child] of from.children) {
    const cloned = { state: {}, children: new Map() };
    copyScope(child, cloned);
    to.children.set(name, cloned);
  }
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
  private readonly writes = new Map<string, unknown>();
  private readonly versions = new Map<string, number>();
  private readonly reads = new Set<string>();
  private trackReads = false;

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
    const value = readState(states, scopes, path) as T | undefined;
    if (this.trackReads) this.noteRead(path, scopes, states);
    return value;
  }

  enableReadTracking(): void {
    this.trackReads = true;
  }

  recordedReads(): ReadonlySet<string> {
    return this.reads;
  }

  versionOf(address: string): number {
    return this.versions.get(address) ?? 0;
  }

  snapshotVersions(): Map<string, number> {
    return new Map(this.versions);
  }

  private noteRead(path: string, scopes: readonly string[], states: readonly Record<string, unknown>[]): void {
    try {
      const resolved = resolveStatePath(path, scopes);
      if (!resolved.walk) {
        this.reads.add(writeAddress(resolved.scopes, resolved.key));
        return;
      }
      for (let index = states.length - 1; index >= 0; index -= 1) {
        const owner = scopes.slice(0, index);
        this.reads.add(writeAddress(owner, resolved.key));
        if (Object.prototype.hasOwnProperty.call(states[index], resolved.key)) return;
      }
    } catch {
      /* Illegal reads fail later through the normal state contract. */
    }
  }

  setState(path: string, value: unknown, scopes: readonly string[] = []): void {
    if (!insideBoundary(scopes, this.frame().isolation)) {
      throw new Error(`State path is outside this isolation boundary: ${path}`);
    }
    const key = writableStateKey(path, scopes);
    defineOwn(current(this.root, scopes).state, key, value);
    const address = writeAddress(scopes, key);
    this.writes.set(address, value);
    this.versions.set(address, (this.versions.get(address) ?? 0) + 1);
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
    for (const key of Object.getOwnPropertyNames(changes)) {
      if (key === "" || key.includes("/")) throw new Error(`State commit has an invalid key '${key}'`);
      defineOwn(next, key, this.frame().isolation.length > 0 ? cloneData(changes[key]) : changes[key]);
    }
    const state = current(this.root, scopes).state;
    for (const key of Object.getOwnPropertyNames(next)) {
      defineOwn(state, key, next[key]);
      const address = writeAddress(scopes, key);
      this.writes.set(address, next[key]);
      this.versions.set(address, (this.versions.get(address) ?? 0) + 1);
    }
  }

  /** Independent context view for one parallel branch. Mutations stay local until merge. */
  fork(): WorkflowContext {
    const cloned = new WorkflowContext(this.commandArgs);
    copyScope(this.root, cloned.root);
    cloned.frames.splice(0, cloned.frames.length, ...this.frames.map((frame) => ({
      inputs: Object.fromEntries(Object.entries(frame.inputs).map(([name, value]) => [name, cloneData(value)])),
      returns: Object.fromEntries(Object.entries(frame.returns).map(([name, values]) => [name, values.map((value) => cloneData(value))])),
      isolation: [...frame.isolation],
    })));
    cloned.importing = this.importing;
    for (const item of this.triggerEvents) cloned.triggerEvents.push({ token: item.token, event: cloneTriggerEvent(item.event) });
    for (const [address, version] of this.versions) cloned.versions.set(address, version);
    cloned.trackReads = this.trackReads;
    return cloned;
  }

  absorbReads(source: WorkflowContext): void {
    for (const address of source.recordedReads()) this.reads.add(address);
  }

  /** Commit this context's writes onto `parent` if versions still match `base`. */
  commitIfCurrent(parent: WorkflowContext, base: ReadonlyMap<string, number>, owner: string): void {
    const touched = new Set([...this.writes.keys(), ...this.reads]);
    for (const address of touched) {
      const expected = base.get(address) ?? 0;
      if (parent.versionOf(address) !== expected) {
        throw new StateConflictError(address.replace("\0", "/"), [owner]);
      }
    }
    parent.applyWrites(this.writes);
    parent.absorbReturns(this);
    parent.absorbReads(this);
  }

  recordedWrites(): ReadonlyMap<string, unknown> {
    return this.writes;
  }

  /** Apply successful branch writes. Caller must already have checked conflicts. */
  applyWrites(writes: ReadonlyMap<string, unknown>): void {
    for (const [address, value] of writes) {
      const split = address.indexOf("\0");
      const scopePath = split === -1 ? "" : address.slice(0, split);
      const key = split === -1 ? address : address.slice(split + 1);
      const scopes = scopePath === "" ? [] : scopePath.split("/");
      defineOwn(current(this.root, scopes).state, key, this.frame().isolation.length > 0 ? cloneData(value) : value);
      this.writes.set(address, value);
      this.versions.set(address, (this.versions.get(address) ?? 0) + 1);
    }
  }

  absorbReturns(source: WorkflowContext): void {
    const from = source.frame();
    const into = this.frame();
    for (const [name, values] of Object.entries(from.returns)) {
      const existing = into.returns[name] ?? [];
      if (values.length > existing.length) into.returns[name] = values.map((value) => cloneData(value));
    }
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
