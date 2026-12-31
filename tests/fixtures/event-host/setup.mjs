import { once } from "node:events";
import { watch } from "node:fs";
import { bindCallback, invoke, releaseTask, retain, unschedule, wait } from "orcell/runtime";
import { scheduler, state } from "./state.mjs";

export default function ({ kind, directory }) {
  unschedule("handler");
  let sequence = 0;
  state.dispatch = bindCallback(async (data = {}) => {
    const id = invoke("handler", { event: { kind, sequence: ++sequence, ...data } });
    try {
      const value = await wait(id);
      state.completed.push(value);
      return value;
    } finally {
      releaseTask(id);
      state.lastId = id;
      state.emit("change");
    }
  });
  state.waitLast = bindCallback(() => wait(state.lastId));
  const dispatch = data => {
    state.dispatch(data).catch(error => { state.errors.push(error); state.emit("change"); });
  };

  let close;
  if (kind === "timer") {
    let interval;
    const timeout = setTimeout(() => {
      dispatch();
      interval = setInterval(dispatch, 10);
    }, 15);
    close = () => { clearTimeout(timeout); clearInterval(interval); };
  } else if (kind === "scheduler") {
    close = scheduler.subscribe(dispatch);
  } else {
    const watcher = watch(directory, (type, filename) => {
      if (filename === "watched.txt") dispatch({ type, filename });
    });
    close = async () => {
      const closed = once(watcher, "close");
      watcher.close();
      await closed;
    };
  }

  state.stop = retain(async () => {
    await close();
    state.cleanups++;
    if (state.gateCleanup) await state.gateCleanup.promise;
    if (state.failCleanup) throw new Error("event source cleanup failed");
  });
  return kind;
}
