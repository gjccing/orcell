import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const OWNER_GRACE_MS = 2_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stale(lockDir: string): Promise<boolean> {
  try {
    const owner = JSON.parse(await readFile(join(lockDir, "owner.json"), "utf8")) as { pid?: number };
    if (typeof owner.pid === "number" && alive(owner.pid)) return false;
    return true;
  } catch {
    const info = await stat(lockDir).catch(() => undefined);
    if (!info) return true;
    return Date.now() - info.mtimeMs > OWNER_GRACE_MS;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cross-process lock based on atomic mkdir. Failed or dead owners can be cleaned up. */
export async function withResourceLock<T>(lockDir: string, body: () => Promise<T>, timeoutMs = 120_000): Promise<T> {
  const started = Date.now();
  await mkdir(dirname(lockDir), { recursive: true });
  while (true) {
    try {
      await mkdir(lockDir);
      await writeFile(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, at: Date.now() }));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await stale(lockDir)) {
        await rm(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for resource lock '${lockDir}'`);
      await sleep(50);
    }
  }
  try {
    return await body();
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
}

export function lockPath(root: string, name: string): string {
  return join(root, "locks", name);
}
