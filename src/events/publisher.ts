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

function safeClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Run-scoped publisher. It assigns envelopes and does not execute cells or control workers. */
export class EventPublisher {
  readonly runId: string;
  readonly events: ExecutionEvent[] = [];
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

  publish<T extends EventType>(input: PublishInput<T>): Promise<ExecutionEvent> {
    if (this.closed) return Promise.resolve(this.events.at(-1) as ExecutionEvent);
    this.sequence += 1;
    const event = Object.freeze(safeClone({
      schemaVersion: EVENT_SCHEMA_VERSION,
      runId: this.runId,
      type: input.type,
      sequence: this.sequence,
      timestamp: new Date().toISOString(),
      ...(input.programIdentity ? { programIdentity: input.programIdentity } : {}),
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      ...(input.visitId ? { visitId: input.visitId } : {}),
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      ...(input.workerId ? { workerId: input.workerId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.artifactId ? { artifactId: input.artifactId } : {}),
      payload: input.payload,
    })) as ExecutionEvent;
    this.events.push(event);
    this.chain = this.chain.then(() => this.dispatch(event));
    return this.chain.then(() => event);
  }

  flush(): Promise<void> {
    return this.chain.then(async () => {
      for (const sink of this.sinks) await sink.flush();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
    for (const sink of this.sinks) await sink.close?.();
  }

  private async dispatch(event: ExecutionEvent): Promise<void> {
    for (const sink of this.sinks) {
      try {
        await sink.write(event);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Observability error: ${message}\n`);
      }
    }
    for (const listener of this.listeners) {
      try {
        await listener(event);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Observability error: ${message}\n`);
      }
    }
  }
}
