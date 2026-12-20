/** A `/` path. Leading `/` starts at `wf`. `./` is the current scope and `../` walks toward `wf`. */

function tokensOf(path: string): { absolute: boolean; tokens: string[] } {
  if (path === "") throw new Error("Path is empty");
  const absolute = path.startsWith("/");
  const tokens = (absolute ? path.slice(1) : path).split("/");
  if (tokens.some((token) => token === "")) throw new Error(`Invalid path: ${path}`);
  return { absolute, tokens };
}

function applyToken(scopes: string[], token: string, path: string): void {
  if (token === ".") return;
  if (token === "..") {
    if (scopes.length === 0) throw new Error(`Path escapes the root scope: ${path}`);
    scopes.pop();
    return;
  }
  scopes.push(token);
}

function directory(path: string, from: readonly string[], tokens: readonly string[], absolute: boolean): string[] {
  const scopes = absolute ? [] : [...from];
  for (const token of tokens) applyToken(scopes, token, path);
  return scopes;
}

function isAncestor(target: readonly string[], from: readonly string[]): boolean {
  return target.length <= from.length && target.every((name, index) => name === from[index]);
}

export function cellReturnPath(scopes: readonly string[] | undefined, name: string): string {
  return `/${[...(scopes ?? []), name].join("/")}`;
}

/** Resolve a return path to its canonical `/scope/cell` form. */
export function resolveReturnPath(path: string, from: readonly string[]): string {
  const { absolute, tokens } = tokensOf(path);
  const name = tokens.at(-1);
  if (name === undefined || name === "." || name === "..") throw new Error(`Return path has no cell: ${path}`);
  const scopes = directory(path, from, tokens.slice(0, -1), absolute);
  return cellReturnPath(scopes, name);
}

export interface ResolvedState {
  scopes: string[];
  key: string;
  /** A bare key walks from the current scope toward `wf`. An explicit path reads that scope only. */
  walk: boolean;
}

/** Resolve a state path. The last segment is the key. Earlier segments choose an ancestor scope. */
export function resolveStatePath(path: string, from: readonly string[]): ResolvedState {
  if (!path.includes("/")) {
    if (path === "." || path === "..") throw new Error(`Invalid state path: ${path}`);
    return { scopes: [...from], key: path, walk: true };
  }
  const { absolute, tokens } = tokensOf(path);
  const key = tokens.at(-1);
  if (key === undefined || key === "." || key === "..") throw new Error(`State path has no key: ${path}`);
  const scopes = directory(path, from, tokens.slice(0, -1), absolute);
  if (!isAncestor(scopes, from)) throw new Error(`State path is outside this scope: ${path}`);
  return { scopes, key, walk: false };
}

/** `setState` writes the caller's own scope, including `./key`. */
export function writableStateKey(path: string, from: readonly string[]): string {
  const resolved = resolveStatePath(path, from);
  if (resolved.walk) return resolved.key;
  if (resolved.scopes.length !== from.length || resolved.scopes.some((name, index) => name !== from[index])) {
    throw new Error(`State path is outside this scope: ${path}`);
  }
  return resolved.key;
}

export function readState(
  states: readonly Record<string, unknown>[],
  from: readonly string[],
  path: string,
): unknown {
  const resolved = resolveStatePath(path, from);
  if (resolved.walk) {
    for (let index = states.length - 1; index >= 0; index -= 1) {
      if (Object.prototype.hasOwnProperty.call(states[index], resolved.key)) return states[index][resolved.key];
    }
    return undefined;
  }
  return states[resolved.scopes.length]?.[resolved.key];
}

export function readReturn(
  returns: Record<string, unknown[]>,
  from: readonly string[],
  path: string,
): unknown {
  return returns[resolveReturnPath(path, from)]?.at(-1);
}

export function readReturns(
  returns: Record<string, unknown[]>,
  from: readonly string[],
  path: string,
): unknown[] {
  return [...(returns[resolveReturnPath(path, from)] ?? [])];
}
