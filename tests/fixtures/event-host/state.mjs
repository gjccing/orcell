import { EventEmitter } from "node:events";

// Each test copies the host into its own directory and gets its own ESM state.
export const state = new EventEmitter();
state.started = [];
state.completed = [];
state.errors = [];
state.cleanups = 0;
state.gate = Promise.withResolvers();

// Controlled host clock. The test chooses when each period elapses.
export const scheduler = {
  subscribe(callback) {
    state.on("period", callback);
    return () => state.off("period", callback);
  },
  tick() { state.emit("period"); },
};
