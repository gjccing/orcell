import { readState, writableStateKey } from "./path.js";

interface ScopeNode {
  state: Record<string, unknown>;
  children: Map<string, ScopeNode>;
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
  /** Cell returns for the whole run. Any scope can read one when the path matches. */
  private readonly returns: Record<string, unknown[]> = {};
  /** Values from `<input>` steps. Names are unique in the workflow. */
  private readonly inputs: Record<string, unknown> = {};

  getState<T = unknown>(path: string, scopes: readonly string[] = []): T | undefined {
    const nodes = chain(this.root, scopes);
    return readState(nodes.map((node) => node.state), scopes, path) as T | undefined;
  }

  setState(path: string, value: unknown, scopes: readonly string[] = []): void {
    current(this.root, scopes).state[writableStateKey(path, scopes)] = value;
  }

  getReturn<T = unknown>(name: string): T | undefined {
    return this.returns[name]?.at(-1) as T | undefined;
  }

  getReturns<T = unknown>(name: string): T[] {
    return [...(this.returns[name] ?? [])] as T[];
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
    return readInput(this.inputs, name);
  }

  recordInput(name: string, value: unknown): void {
    this.inputs[name] = value;
  }

  /** Own state of each scope from `wf` to the caller. Index 0 is the root. */
  snapshot(scopes: readonly string[] = []): {
    scopes: string[];
    states: Record<string, unknown>[];
    returns: Record<string, unknown[]>;
    args: string[];
    inputs: Record<string, unknown>;
  } {
    return {
      scopes: [...scopes],
      states: chain(this.root, scopes).map((node) => ({ ...node.state })),
      args: [...this.commandArgs],
      inputs: { ...this.inputs },
      returns: Object.fromEntries(
        Object.entries(this.returns).map(([name, values]) => [
          name,
          [...values],
        ]),
      ),
    };
  }

  /** Writes land on the scope that ran the cell, so a parent keeps its own values. */
  commit(changes: Record<string, unknown>, scopes: readonly string[] = []): void {
    Object.assign(current(this.root, scopes).state, changes);
  }

  recordReturn(name: string, value: unknown): void {
    (this.returns[name] ??= []).push(value);
  }
}
