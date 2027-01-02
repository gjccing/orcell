import type { ContainerTrace } from "./observability.js";

export type ResourceCleanup = () => void | Promise<void>;

export type ResourceOutcome =
  | { readonly status: "released" }
  | {
      readonly status: "failed";
      readonly error: unknown;
    };

export type ResourceRelease = () => Promise<ResourceOutcome>;

export type ResourceRegistry = {
  retain(cleanup: ResourceCleanup, keepsAlive?: boolean): ResourceRelease;

  hasActiveResources(): boolean;
  hasRetainedResources(): boolean;

  waitForChange(): Promise<void>;

  getFailure(): { readonly reason: unknown } | undefined;

  closeAdmission(): void;

  disposeAll(): Promise<void>;

  subscribe(listener: () => void): () => void;
};

type ResourceState = "active" | "releasing" | "released" | "failed";

type ResourceRecord = {
  readonly cleanup: ResourceCleanup;
  readonly keepsAlive: boolean;
  state: ResourceState;
  readonly order: number;
  readonly observation?: ReturnType<ContainerTrace["retain"]>;
  readonly resolve: (outcome: ResourceOutcome) => void;
  readonly release: ResourceRelease;
};

// Keep the handle outside the registry closure. After cleanup even the
// completion promise can carry an AsyncLocalStorage binding, so keep only the outcome.
function createRelease(current: ResourceRelease | ResourceOutcome): ResourceRelease {
  return async () => {
    if (typeof current === "function") current = await current();
    return current;
  };
}

export function createResourceRegistry(trace?: ContainerTrace): ResourceRegistry {
  const resources = new Set<ResourceRecord>();
  let nextOrder = 0;
  let retained = 0;
  let failure: { order: number; reason: unknown } | undefined;
  let admissionClosed = false;
  let pendingChange = false;
  let waiters: Array<() => void> = [];
  let disposing: Promise<void> | undefined;
  const listeners = new Set<() => void>();

  function notifyChange(): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Observer errors must not change resource outcomes or stop later listeners.
      }
    }

    if (waiters.length === 0) {
      pendingChange = true;
      return;
    }

    const current = waiters;
    waiters = [];
    pendingChange = false;
    for (const resolve of current) {
      resolve();
    }
  }

  async function executeCleanup(record: ResourceRecord): Promise<void> {
    let outcome: ResourceOutcome;
    try {
      await record.cleanup();
      outcome = Object.freeze({ status: "released" });
      record.state = "released";
    } catch (error) {
      outcome = Object.freeze({ status: "failed", error });
      record.state = "failed";
      if (failure === undefined || record.order < failure.order) {
        failure = { order: record.order, reason: error };
      }
    }

    record.observation?.end(outcome);
    resources.delete(record);
    if (record.keepsAlive) retained--;
    const pause = !admissionClosed && trace?.backpressure();
    if (pause) void pause.then(() => record.resolve(outcome));
    else record.resolve(outcome);
    notifyChange();
  }

  function startRelease(record: ResourceRecord): void {
    if (record.state !== "active") {
      return;
    }

    record.state = "releasing";
    record.observation?.release();
    notifyChange();
    void executeCleanup(record);
  }

  function createRecord(cleanup: ResourceCleanup, keepsAlive: boolean): ResourceRecord {
    let resolve!: (outcome: ResourceOutcome) => void;
    const completion = new Promise<ResourceOutcome>((res) => {
      resolve = res;
    });

    const record: ResourceRecord = {
      cleanup, keepsAlive,
      state: "active",
      observation: trace?.retain(nextOrder, keepsAlive),
      order: nextOrder++,
      resolve,
      release: createRelease(() => {
        startRelease(record);
        return completion;
      }),
    };

    return record;
  }

  return {
    retain(cleanup, keepsAlive = true) {
      if (admissionClosed) {
        throw new Error("Cannot retain a resource after admission is closed");
      }

      const record = createRecord(cleanup, keepsAlive);
      if (keepsAlive) retained++;
      resources.add(record);
      notifyChange();
      return record.release;
    },

    hasActiveResources() {
      return resources.size > 0;
    },

    hasRetainedResources() {
      return retained > 0;
    },

    waitForChange() {
      if (pendingChange) {
        pendingChange = false;
        return Promise.resolve();
      }

      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },

    getFailure() {
      return failure === undefined ? undefined : { reason: failure.reason };
    },

    closeAdmission() {
      if (admissionClosed) {
        return;
      }
      admissionClosed = true;
      notifyChange();
    },

    disposeAll() {
      if (disposing !== undefined) {
        return disposing;
      }

      if (!admissionClosed) {
        admissionClosed = true;
        notifyChange();
      }
      disposing = Promise.all(
        [...resources].map((record) => record.release()),
      ).then(() => undefined);
      return disposing;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
