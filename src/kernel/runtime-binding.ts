import { AsyncLocalStorage } from "node:async_hooks";
import type { ContainerLifecycle } from "./container-lifecycle.js";
import type { ResourceRegistry } from "./resource-registry.js";
import type { SequentialScheduler } from "./sequential-scheduler.js";

export type RuntimeOwner = {
  readonly instanceId: string;
  readonly scheduler: SequentialScheduler;
  readonly resources: ResourceRegistry;
  readonly lifecycle: Pick<ContainerLifecycle, "getStatus">;
};

export type RuntimeContext = RuntimeOwner & {
  readonly taskId: string;
  readonly signal: AbortSignal;
};

// Resolve through a single owner slot so escaped callbacks and async resources
// keep their original identity and signal without pinning a finished container.
export function taskBinding(
  owner: () => RuntimeOwner,
  taskId: string,
  signal: AbortSignal,
): RuntimeContext {
  return {
    instanceId: owner().instanceId, taskId, signal,
    get scheduler() { return owner().scheduler; },
    get resources() { return owner().resources; },
    get lifecycle() { return owner().lifecycle; },
  };
}

const storage = new AsyncLocalStorage<RuntimeContext>();

export function runWithRuntimeContext<T>(
  binding: RuntimeContext,
  callback: () => T,
): T {
  return storage.run(binding, callback);
}

export function runWithoutRuntimeContext<T>(callback: () => T): T {
  return storage.exit(callback);
}

export function getRuntimeContext(): RuntimeContext | undefined {
  return storage.getStore();
}

export function requireRuntimeContext(): RuntimeContext {
  const binding = storage.getStore();
  if (binding === undefined) {
    throw new Error("Runtime context is not available");
  }
  return binding;
}

export function bindRuntimeCallback<TThis, TArgs extends unknown[], TResult>(
  callback: (this: TThis, ...args: TArgs) => TResult,
): (this: TThis, ...args: TArgs) => TResult {
  const binding = storage.getStore();
  return function (this: TThis, ...args: TArgs): TResult {
    if (binding === undefined) {
      return storage.exit(() => callback.apply(this, args));
    }
    return storage.run(binding, () => callback.apply(this, args));
  };
}
