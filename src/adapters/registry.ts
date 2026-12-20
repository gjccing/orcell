import type { LanguageAdapter } from "./contract.js";

export class AdapterRegistry {
  private readonly adapters = new Map<string, LanguageAdapter>();

  register(adapter: LanguageAdapter): void {
    if (this.adapters.has(adapter.id)) throw new Error(`Language adapter '${adapter.id}' is already registered`);
    this.adapters.set(adapter.id, adapter);
  }

  resolve(id: string): LanguageAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`Language adapter '${id}' is not registered`);
    return adapter;
  }

  forLanguage(language: string): LanguageAdapter {
    for (const adapter of this.adapters.values()) {
      if (adapter.supports(language)) return adapter;
    }
    throw new Error(`Unsupported language '${language}'; use 'javascript' or 'typescript'`);
  }
}
