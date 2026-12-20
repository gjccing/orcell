import { EVENT_SCHEMA_VERSION, type EventListener, type EventPayload, type EventSink, type EventType, type ExecutionEvent } from "./types.js";

export interface PublishInput<T extends EventType = EventType> {
  type: T;
  payload: EventPayload<T>;
  programIdentity?: string;
  nodeId?: string;
  visitId?: string;
  attemptId?: string;
  workerId?: string;
  requestId?: string;
  artifactId?: string;
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const item of Object.values(value as object)) freeze(item);
  }
  return value;
}

function reportObservability(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  try {
    process.stderr.write(`Observability error: ${message}\n`);
  } catch {
    /* Observability failure must not replace the workflow result. */
  }
}

/** Independent event snapshot. Observability must not freeze or mutate runtime data. */
function snapshotEvent(event: ExecutionEvent): ExecutionEvent {
  return freeze(structuredClone(event));
}

/** Run-scoped publisher. It assigns envelopes and does not execute cells or control workers. */
export class EventPublisher {
  readonly runId: string;
  private sequence = 0;
  private readonly sinks: EventSink[] = [];
  private readonly listeners = new Set<EventListener>();
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(runId: string) {
    this.runId = runId;
  }

  addSink(sink: EventSink): void {
    this.sinks.push(sink);
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish<T extends EventType>(input: PublishInput<T>): Promise<ExecutionEvent | undefined> {
    if (this.closed) return Promise.resolve(undefined);
    let event: ExecutionEvent;
    try {
      event = snapshotEvent({
        schemaVersion: EVENT_SCHEMA_VERSION,
        runId: this.runId,
        type: input.type,
        sequence: this.sequence + 1,
        timestamp: new Date().toISOString(),
        ...(input.programIdentity ? { programIdentity: input.programIdentity } : {}),
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.visitId ? { visitId: input.visitId } : {}),
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        ...(input.workerId ? { workerId: input.workerId } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.artifactId ? { artifactId: input.artifactId } : {}),
        payload: input.payload,
      } as ExecutionEvent);
    } catch (error) {
      reportObservability(error);
      return Promise.resolve(undefined);
    }
    this.sequence += 1;
    this.chain = this.chain.then(() => this.dispatch(event)).catch(reportObservability);
    return this.chain.then(() => event);
  }

  flush(): Promise<void> {
    return this.chain.then(async () => {
      for (const sink of this.sinks) {
        try {
          await sink.flush();
        } catch (error) {
          reportObservability(error);
        }
      }
    }).catch(reportObservability);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
    for (const sink of this.sinks) {
      try {
        await sink.close?.();
      } catch (error) {
        reportObservability(error);
      }
    }
  }

  private async dispatch(event: ExecutionEvent): Promise<void> {
    for (const sink of this.sinks) {
      try {
        await sink.write(event);
      } catch (error) {
        reportObservability(error);
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        await listener(event);
      } catch (error) {
        reportObservability(error);
      }
    }
  }
}
