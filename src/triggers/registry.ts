import type { TriggerDeclaration, TriggerProvider } from "./types.js";
import { isPlainObject } from "./types.js";

/** Per-run provider registry. It is not a process-wide singleton. */
export class TriggerRegistry {
  private readonly providers = new Map<string, TriggerProvider>();

  register(provider: TriggerProvider): void {
    if (!provider.type) throw new Error("Trigger provider requires a type");
    if (this.providers.has(provider.type)) {
      throw new Error(`Trigger provider '${provider.type}' is already registered`);
    }
    this.providers.set(provider.type, provider);
  }

  has(type: string): boolean {
    return this.providers.has(type);
  }

  resolve(type: string): TriggerProvider {
    const provider = this.providers.get(type);
    if (!provider) throw new Error(`Unknown trigger provider '${type}'`);
    return provider;
  }

  validate(declaration: TriggerDeclaration): void {
    if (!declaration.type) throw new Error("Trigger type is empty");
    if (!isPlainObject(declaration.config)) {
      throw new Error(`Trigger '${declaration.type}' config must be a JSON object`);
    }
    this.resolve(declaration.type).validateConfig(declaration.config);
  }
}
