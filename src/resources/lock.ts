import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const OWNER_GRACE_MS = 2_000;

interface LockOwner {
  pid?: number;
  token?: string;
  at?: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readOwner(lockDir: string): Promise<LockOwner | undefined> {
  try {
    return JSON.parse(await readFile(join(lockDir, "owner.json"), "utf8")) as LockOwner;
  } catch {
    return undefined;
  }
}

async function stale(lockDir: string): Promise<boolean> {
  const owner = await readOwner(lockDir);
  if (owner && typeof owner.pid === "number" && alive(owner.pid)) return false;
  if (owner) return true;
  const info = await stat(lockDir).catch(() => undefined);
  if (!info) return true;
  return Date.now() - info.mtimeMs > OWNER_GRACE_MS;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reclaim a stale lock by renaming it first. A rename succeeds for only one process,
 * and a mismatched owner token is restored so a newly acquired lock is left alone.
 */
async function reclaimStale(lockDir: string): Promise<void> {
  if (!(await stale(lockDir))) return;
  const observed = await readOwner(lockDir);
  const observedToken = observed?.token;
  const trash = `${lockDir}.reclaim-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await rename(lockDir, trash);
  } catch {
    return;
  }
  const moved = await readOwner(trash);
  const stolenLive = Boolean(moved?.pid && alive(moved.pid));
  const tokenChanged = Boolean(observedToken && moved?.token && observedToken !== moved.token);
  if (stolenLive || tokenChanged) {
    try {
      await rename(trash, lockDir);
    } catch {
      // Another process already created a replacement lock; leave that lock in place.
    }
    return;
  }
  await rm(trash, { recursive: true, force: true });
}

async function releaseIfOwned(lockDir: string, token: string): Promise<void> {
  const owner = await readOwner(lockDir);
  if (owner?.pid === process.pid && owner.token === token) {
    await rm(lockDir, { recursive: true, force: true });
  }
}

/** Cross-process lock based on atomic mkdir. Failed or dead owners can be cleaned up. */
export async function withResourceLock<T>(lockDir: string, body: () => Promise<T>, timeoutMs = 120_000): Promise<T> {
  const started = Date.now();
  const token = randomBytes(8).toString("hex");
  await mkdir(dirname(lockDir), { recursive: true });
  while (true) {
    try {
      await mkdir(lockDir);
      await writeFile(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token, at: Date.now() }));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await reclaimStale(lockDir);
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for resource lock '${lockDir}'`);
      await sleep(50);
    }
  }
  try {
    return await body();
  } finally {
    await releaseIfOwned(lockDir, token);
  }
}

export function lockPath(root: string, name: string): string {
  return join(root, "locks", name);
}
