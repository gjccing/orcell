import type {
  ResourceCleanup,
  ResourceOutcome,
  ResourceRegistry,
  ResourceRelease,
} from "../src/runtime/resource-registry.js";
import { createResourceRegistry } from "../src/runtime/resource-registry.js";

const registry: ResourceRegistry = createResourceRegistry();
const cleanup: ResourceCleanup = async () => {};
const release: ResourceRelease = registry.retain(cleanup);
const outcome: Promise<ResourceOutcome> = release();
const active: boolean = registry.hasActiveResources();
const changed: Promise<void> = registry.waitForChange();
const failure: { readonly reason: unknown } | undefined = registry.getFailure();
const closed: void = registry.closeAdmission();
const disposed: Promise<void> = registry.disposeAll();
const unsubscribe: () => void = registry.subscribe(() => {});

void outcome;
void active;
void changed;
void failure;
void closed;
void disposed;
void unsubscribe;

const released: ResourceOutcome = { status: "released" };
const failed: ResourceOutcome = { status: "failed", error: undefined };

void released;
void failed;

// @ts-expect-error ResourceOutcome does not include pending
const pending: ResourceOutcome = { status: "pending" };

// @ts-expect-error ResourceRegistry does not expose list
registry.list;

void pending;
