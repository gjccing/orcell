export type ResourceCleanup = () => void | Promise<void>;

export type ResourceOutcome =
  | { readonly status: "released" }
  | {
      readonly status: "failed";
      readonly error: unknown;
    };

export type ResourceRelease = () => Promise<ResourceOutcome>;

export type ResourceRegistry = {
  retain(cleanup: ResourceCleanup): ResourceRelease;

  hasActiveResources(): boolean;

  waitForChange(): Promise<void>;

  getFailure(): { readonly reason: unknown } | undefined;

  closeAdmission(): void;

  disposeAll(): Promise<void>;

  subscribe(listener: () => void): () => void;
};

type ResourceState = "active" | "releasing" | "released" | "failed";

type ResourceRecord = {
  readonly cleanup: ResourceCleanup;
  state: ResourceState;
  outcome: ResourceOutcome | undefined;
  readonly completion: Promise<ResourceOutcome>;
  readonly resolve: (outcome: ResourceOutcome) => void;
  readonly release: ResourceRelease;
};

export function createResourceRegistry(): ResourceRegistry {
  const resources: ResourceRecord[] = [];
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

  function isActive(record: ResourceRecord): boolean {
    return record.state === "active" || record.state === "releasing";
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
    }

    record.outcome = outcome;
    record.resolve(outcome);
    notifyChange();
  }

  function startRelease(record: ResourceRecord): void {
    if (record.state !== "active") {
      return;
    }

    record.state = "releasing";
    notifyChange();
    void executeCleanup(record);
  }

  function createRecord(cleanup: ResourceCleanup): ResourceRecord {
    let resolve!: (outcome: ResourceOutcome) => void;
    const completion = new Promise<ResourceOutcome>((res) => {
      resolve = res;
    });

    const record: ResourceRecord = {
      cleanup,
      state: "active",
      outcome: undefined,
      completion,
      resolve,
      release: async () => {
        startRelease(record);
        return completion;
      },
    };

    return record;
  }

  return {
    retain(cleanup) {
      if (admissionClosed) {
        throw new Error("Cannot retain a resource after admission is closed");
      }

      const record = createRecord(cleanup);
      resources.push(record);
      notifyChange();
      return record.release;
    },

    hasActiveResources() {
      return resources.some(isActive);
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
      for (const record of resources) {
        if (record.outcome?.status === "failed") {
          return { reason: record.outcome.error };
        }
      }
      return undefined;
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
        resources.filter(isActive).map((record) => record.release()),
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
