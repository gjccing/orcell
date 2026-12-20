import type { Executor } from "./executor.js";

/** Explicit executor table. The composition root registers implementations. */
export class ExecutorRegistry {
  private readonly executors = new Map<string, Executor>();

  register(executor: Executor): void {
    if (this.executors.has(executor.kind)) {
      throw new Error(`Executor '${executor.kind}' is already registered`);
    }
    this.executors.set(executor.kind, executor);
  }

  resolve(kind: string): Executor {
    const executor = this.executors.get(kind);
    if (!executor) throw new Error(`Executor '${kind}' is not registered`);
    return executor;
  }

  has(kind: string): boolean {
    return this.executors.has(kind);
  }
}
