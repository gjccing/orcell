/** Serializable trigger event delivered to one container instance. */
export interface TriggerEvent {
  id: string;
  type: string;
  timestamp: string;
  payload: unknown;
  metadata?: Record<string, unknown>;
}

export interface TriggerDeclaration {
  type: string;
  config: Record<string, unknown>;
}

export interface TriggerOpenInput {
  config: Record<string, unknown>;
  signal: AbortSignal;
  args: readonly string[];
  definitionPath: string;
}

/** One opened event source. `next` is pull-based and must honor abort. */
export interface TriggerSubscription {
  next(signal?: AbortSignal): Promise<TriggerEvent | undefined>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}

export interface TriggerProvider {
  readonly type: string;
  /** Continuous sources stay open until stopped. Finite sources complete naturally. */
  readonly continuous: boolean;
  validateConfig(config: Record<string, unknown>): void;
  open(input: TriggerOpenInput): Promise<TriggerSubscription>;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertJsonValue(value: unknown, label: string): void {
  if (value === undefined) return;
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error(`${label} is not serializable`);
    JSON.parse(encoded);
  } catch {
    throw new Error(`${label} is not serializable`);
  }
}

export function cloneTriggerEvent(event: TriggerEvent): TriggerEvent {
  if (!event || typeof event.id !== "string" || event.id === "") {
    throw new Error("Trigger event id is required");
  }
  if (typeof event.type !== "string" || event.type === "") {
    throw new Error("Trigger event type is required");
  }
  if (typeof event.timestamp !== "string" || event.timestamp === "") {
    throw new Error("Trigger event timestamp is required");
  }
  assertJsonValue(event.payload, "Trigger event payload");
  if (event.metadata !== undefined) {
    if (!isPlainObject(event.metadata)) throw new Error("Trigger event metadata must be a JSON object");
    assertJsonValue(event.metadata, "Trigger event metadata");
  }
  return JSON.parse(JSON.stringify(event)) as TriggerEvent;
}
