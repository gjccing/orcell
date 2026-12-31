import { getSignal } from "orcell/runtime";
import { state } from "./state.mjs";

export default async function ({ event }) {
  const signal = getSignal();
  state.started.push(event);
  state.emit("change");
  const stopped = Promise.withResolvers();
  const onAbort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    await Promise.race([state.gate.promise, stopped.promise]);
    if (state.failTask) throw new Error("event handler failed");
    return event;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
