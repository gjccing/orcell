import { randomBytes } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { resolveWorkspaceIdentity } from "./git-workspace.mjs";
import { throwIfAborted } from "./process.mjs";

const LOCK_NAME = "orcell-development.lock";
const managedChildren = new Set();

export function registerManagedChild(child) {
  const record = {
    child,
    pgid: typeof child?.pid === "number" ? child.pid : null,
  };
  managedChildren.add(record);
  child.once?.("exit", () => {
    void refreshManagedChild(record);
  });
  return record;
}

export function unregisterManagedChild(child) {
  for (const record of managedChildren) {
    if (record.child === child) {
      managedChildren.delete(record);
    }
  }
}

export async function hasRunningManagedChildren() {
  for (const record of [...managedChildren]) {
    const state = processGroupState(record);
    if (state !== "stopped") {
      return true;
    }
    managedChildren.delete(record);
  }
  return false;
}

export function processGroupState(record) {
  const child = record.child;
  const parentRunning =
    child.exitCode === null && child.signalCode === null;
  if (process.platform === "win32" || record.pgid === null) {
    if (parentRunning) {
      return "running";
    }
    return "unknown";
  }
  try {
    process.kill(-record.pgid, 0);
    return "running";
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ESRCH") {
      return parentRunning ? "running" : "stopped";
    }
    if (error && typeof error === "object" && error.code === "EPERM") {
      return "running";
    }
    return "unknown";
  }
}

export async function acquireWorkspaceLock(request, signal) {
  const abortSignal = signal ?? new AbortController().signal;
  throwIfAborted(abortSignal);
  const identity = await resolveWorkspaceIdentity(request.cwd, abortSignal);
  const lockPath = join(identity.gitDir, LOCK_NAME);
  const ownerToken = request.ownerToken ?? randomBytes(16).toString("hex");
  const record = {
    ownerToken,
    pid: process.pid,
    planId: request.planId,
    runId: request.runId,
    workspace: identity.canonicalRoot,
    createdAt: new Date().toISOString(),
  };

  let handle = null;
  let created = false;
  const onAbort = () => {};
  abortSignal.addEventListener("abort", onAbort, { once: true });
  try {
    handle = await open(lockPath, "wx", 0o600);
    created = true;
    throwIfAborted(abortSignal);
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
    throwIfAborted(abortSignal);
    await handle.close();
    handle = null;
  } catch (error) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // The handle may already be closed.
      }
    }
    if (created) {
      try {
        await unlink(lockPath);
      } catch {
        // The lock file may already have been removed.
      }
    }
    if (error && typeof error === "object" && error.code === "EEXIST") {
      const existing = await readLockFile(lockPath);
      return {
        ok: false,
        reason: existing.ok ? "lock_held" : "lock_unreadable",
        lock: existing.lock,
        workspace: identity.canonicalRoot,
      };
    }
    throw error;
  } finally {
    abortSignal.removeEventListener("abort", onAbort);
  }

  let released = false;
  let releaseInFlight = null;
  return {
    ok: true,
    lock: record,
    lockPath,
    workspace: identity.canonicalRoot,
    async release() {
      if (released) {
        return { ok: true, alreadyReleased: true };
      }
      if (releaseInFlight !== null) {
        return releaseInFlight;
      }
      releaseInFlight = (async () => {
        if (await hasRunningManagedChildren()) {
          return { ok: false, reason: "children_running" };
        }
        const result = await releaseWorkspaceLock({
          cwd: identity.canonicalRoot,
          ownerToken,
        });
        if (result.ok || result.reason === "missing") {
          released = true;
          return { ok: true, alreadyReleased: result.reason === "missing" };
        }
        return result;
      })();
      try {
        return await releaseInFlight;
      } finally {
        if (!released) {
          releaseInFlight = null;
        }
      }
    },
  };
}

export async function releaseWorkspaceLock(request) {
  if (await hasRunningManagedChildren()) {
    return { ok: false, reason: "children_running" };
  }
  const identity = await resolveWorkspaceIdentity(
    request.cwd,
    new AbortController().signal,
  );
  const lockPath = join(identity.gitDir, LOCK_NAME);
  const existing = await readLockFile(lockPath);
  if (!existing.ok) {
    return { ok: existing.reason === "missing", reason: existing.reason };
  }
  if (existing.lock.ownerToken !== request.ownerToken) {
    return { ok: false, reason: "not_owner", lock: existing.lock };
  }
  const tombstone = `${lockPath}.${request.ownerToken}.${process.pid}.${randomBytes(8).toString("hex")}.release`;
  try {
    await rename(lockPath, tombstone);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { ok: true, reason: "missing" };
    }
    throw error;
  }
  const moved = await readLockFile(tombstone);
  if (!moved.ok || moved.lock.ownerToken !== request.ownerToken) {
    try {
      await rename(tombstone, lockPath);
    } catch {
      // Another holder may already have created a new lock.
    }
    return { ok: false, reason: "not_owner", lock: moved.lock };
  }
  await unlink(tombstone);
  return { ok: true };
}

export async function readWorkspaceLock(request, signal) {
  const identity = await resolveWorkspaceIdentity(
    request.cwd,
    signal ?? new AbortController().signal,
  );
  const lockPath = join(identity.gitDir, LOCK_NAME);
  const existing = await readLockFile(lockPath);
  return {
    ...existing,
    lockPath,
    workspace: identity.canonicalRoot,
  };
}

async function refreshManagedChild(record) {
  if (processGroupState(record) === "stopped") {
    managedChildren.delete(record);
  }
}

async function readLockFile(lockPath) {
  try {
    const text = await readFile(lockPath, "utf8");
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      return { ok: false, reason: "lock_unreadable", lock: null };
    }
    if (
      value === null ||
      typeof value !== "object" ||
      typeof value.ownerToken !== "string" ||
      value.ownerToken.trim() === "" ||
      !Number.isInteger(value.pid) ||
      typeof value.planId !== "string" ||
      typeof value.runId !== "string" ||
      typeof value.workspace !== "string"
    ) {
      return { ok: false, reason: "lock_unreadable", lock: value };
    }
    return { ok: true, lock: value };
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return { ok: false, reason: "missing", lock: null };
    }
    return { ok: false, reason: "lock_unreadable", lock: null };
  }
}
