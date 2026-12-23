export type ResourceOwnership = "owned" | "borrowed";

export interface LifecycleResource {
  name: string;
  ownership: ResourceOwnership;
  close(): Promise<void> | void;
}

export interface CleanupFailure {
  name: string;
  message: string;
}

export interface CleanupResult {
  failures: CleanupFailure[];
}

/** Idempotent resource bag. Owned resources close; borrowed resources stay with their owner. */
export class ResourceBag {
  private readonly resources: LifecycleResource[] = [];
  private closing: Promise<CleanupResult> | undefined;
  private closed = false;

  own(resource: Omit<LifecycleResource, "ownership">): void {
    this.add({ ...resource, ownership: "owned" });
  }

  borrow(resource: Omit<LifecycleResource, "ownership">): void {
    this.add({ ...resource, ownership: "borrowed" });
  }

  get size(): number {
    return this.resources.length;
  }

  ownedNames(): string[] {
    return this.resources.filter((resource) => resource.ownership === "owned").map((resource) => resource.name);
  }

  borrowedNames(): string[] {
    return this.resources.filter((resource) => resource.ownership === "borrowed").map((resource) => resource.name);
  }

  close(): Promise<CleanupResult> {
    if (this.closing) return this.closing;
    this.closing = this.closeOwned();
    return this.closing;
  }

  private add(resource: LifecycleResource): void {
    if (this.closed || this.closing) {
      throw new Error(`Cannot add resource '${resource.name}' after cleanup started`);
    }
    this.resources.push(resource);
  }

  private async closeOwned(): Promise<CleanupResult> {
    const failures: CleanupFailure[] = [];
    for (const resource of [...this.resources].reverse()) {
      if (resource.ownership !== "owned") continue;
      try {
        await resource.close();
      } catch (error) {
        failures.push({
          name: resource.name,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.closed = true;
    return { failures };
  }
}

export function combineCleanup(...results: CleanupResult[]): CleanupResult {
  const failures: CleanupFailure[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    for (const failure of result.failures) {
      const key = `${failure.name}\0${failure.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      failures.push(failure);
    }
  }
  return { failures };
}

/** Share one close invocation so an early shutdown and later cleanup await the same result. */
export function onceClose(close: () => Promise<void> | void): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    if (!pending) pending = Promise.resolve().then(() => close());
    return pending;
  };
}

export function cleanupMessage(result: CleanupResult): string | undefined {
  if (result.failures.length === 0) return undefined;
  return result.failures.map((failure) => `${failure.name}: ${failure.message}`).join("; ");
}

export function throwIfCleanupFailed(result: CleanupResult): void {
  const message = cleanupMessage(result);
  if (message) throw new Error(`Container cleanup failed: ${message}`);
}
