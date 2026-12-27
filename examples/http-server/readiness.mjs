import { watch } from "node:fs";
import { access } from "node:fs/promises";
import { dirname } from "node:path";

export async function waitForReady(path, workflow) {
  const file = createFileWait(path);
  try {
    await Promise.race([
      file.promise,
      workflow.then(() => {
        throw new Error("Workflow ended before readiness");
      }),
    ]);
  } finally {
    file.close();
  }
}

export function createFileWait(path) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let watcher;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    watcher?.close();
    resolve();
  }

  function fail(error) {
    reject(error);
    close();
  }

  async function check() {
    try {
      await access(path);
      close();
    } catch (error) {
      if (closed) return;
      if (error.code !== "ENOENT") {
        fail(error);
        return;
      }
      if (watcher) return;
      try {
        watcher = watch(dirname(path), check);
        watcher.once("error", fail);
        // Catch a rename between the initial access and watcher registration.
        void check();
      } catch (watchError) {
        fail(watchError);
      }
    }
  }

  void check();
  return { promise, close };
}
