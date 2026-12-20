import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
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

function sameOwner(left: LockOwner | undefined, right: LockOwner | undefined): boolean {
  if (!left || !right) return left === right;
  return left.pid === right.pid && left.token === right.token && left.at === right.at;
}

/** A missing lock is not stale. Stale means the directory exists and its owner is gone. */
async function stale(lockDir: string): Promise<boolean> {
  const info = await stat(lockDir).catch(() => undefined);
  if (!info) return false;
  const owner = await readOwner(lockDir);
  if (owner && typeof owner.pid === "number" && alive(owner.pid)) return false;
  if (owner) return true;
  return Date.now() - info.mtimeMs > OWNER_GRACE_MS;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reclaim a stale lock only while holding a reclaim mutex.
 * The live lock directory is never renamed away and restored later.
 */
async function reclaimStale(lockDir: string): Promise<void> {
  if (!(await exists(lockDir)) || !(await stale(lockDir))) return;
  const reclaimDir = `${lockDir}.reclaiming`;
  try {
    await mkdir(reclaimDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!(await exists(reclaimDir))) return;
    if (await stale(reclaimDir)) {
      throw new Error(`Stale reclaim lock '${reclaimDir}' cannot be recovered safely`);
    }
    return;
  }
  try {
    await writeFile(join(reclaimDir, "owner.json"), JSON.stringify({ pid: process.pid, token: randomBytes(8).toString("hex"), at: Date.now() }));
    if (!(await exists(lockDir)) || !(await stale(lockDir))) return;
    const owner = await readOwner(lockDir);
    if (owner?.pid && alive(owner.pid)) return;
    const current = await readOwner(lockDir);
    if (!sameOwner(owner, current)) return;
    if (current?.pid && alive(current.pid)) return;
    if (!(await exists(lockDir)) || !(await stale(lockDir))) return;
    await rm(lockDir, { recursive: true, force: true });
  } finally {
    await rm(reclaimDir, { recursive: true, force: true });
  }
}

async function releaseIfOwned(lockDir: string, token: string): Promise<void> {
  const owner = await readOwner(lockDir);
  if (owner?.pid !== process.pid || owner.token !== token) return;
  const current = await readOwner(lockDir);
  if (current?.pid === process.pid && current.token === token) {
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
