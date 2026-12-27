import { channel } from "node:diagnostics_channel";
import { formatWithOptions } from "node:util";
import { getRuntimeContext, runWithoutRuntimeContext } from "./runtime-binding.js";

const levels = ["log", "info", "debug", "warn", "error"] as const;
export type ConsoleLevel = typeof levels[number];
type Writer = (level: ConsoleLevel, text: string) => void;

// A bound callback can still log after its setup task has completed.
const writers = new WeakMap<AbortSignal, Writer>();
let runs = 0;
const channels = levels.map(level => ({
  source: channel(`console.${level}`),
  receive(args: unknown) {
    const context = getRuntimeContext();
    if (!context || !Array.isArray(args)) return;
    const write = writers.get(context.signal);
    if (!write) return;
    // Diagnostic subscribers must not throw or recursively capture themselves.
    try {
      runWithoutRuntimeContext(() => {
        write(level, formatWithOptions({ customInspect: false, getters: false }, ...args));
      });
    } catch {
      // Formatting a user object may throw. Leave console's own delivery alone.
    }
  },
}));

export function captureConsole() {
  if (++runs === 1) {
    for (const { source, receive } of channels) source.subscribe(receive);
  }
  let open = true;
  return {
    bind(signal: AbortSignal, write: Writer) {
      writers.set(signal, (level, text) => {
        if (open) write(level, text);
      });
    },
    close() {
      open = false;
      if (--runs === 0) {
        for (const { source, receive } of channels) source.unsubscribe(receive);
      }
    },
  };
}
