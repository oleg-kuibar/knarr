import { mkdir, stat, rm, utimes } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isNodeError } from "./fs.js";
import { isDryRun } from "./logger.js";
import { recordMutation } from "./dry-run.js";

const DEFAULTS = {
  wait: 2500,
  minTimeout: 100,
  maxTimeout: 1000,
  factor: 2,
  stale: 30000,
};

interface FileLockOptions {
  staleMs?: number;
  waitMs?: number;
}

/**
 * Execute a function while holding a directory-based lock.
 * Uses `mkdir` (non-recursive) as an atomic lock primitive — mkdir is atomic on all OSes.
 * Implements retry with exponential backoff and stale detection via stat mtime.
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  lockOptions?: FileLockOptions
): Promise<T> {
  if (isDryRun()) {
    recordMutation({ type: "lock-skip", path: filePath });
    return fn();
  }

  await mkdir(dirname(filePath), { recursive: true });

  const lockDir = filePath + ".lk";
  const stale = lockOptions?.staleMs ?? DEFAULTS.stale;
  const wait = lockOptions?.waitMs ?? DEFAULTS.wait;
  const deadline = Date.now() + wait;

  for (let attempt = 0; !(await tryLock(lockDir, stale)); attempt++) {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) {
      throw new Error(
        `Failed to acquire lock after waiting ${Math.round(wait / 1000)}s. Another Knarr process may be running. If this persists, delete ${lockDir} and retry.`,
      );
    }
    await sleep(Math.min(DEFAULTS.minTimeout * DEFAULTS.factor ** attempt, DEFAULTS.maxTimeout, remaining));
  }

  const heartbeat = setInterval(() => {
    const now = new Date();
    utimes(lockDir, now, now).catch(() => undefined);
  }, stale / 3);
  heartbeat.unref();

  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    await rm(lockDir, { recursive: true, force: true });
  }
}

async function tryLock(lockDir: string, stale: number): Promise<boolean> {
  try {
    await mkdir(lockDir);
    return true;
  } catch (err) {
    if (!isNodeError(err) || err.code !== "EEXIST") throw err;
  }
  const lockedAt = await stat(lockDir).then((s) => s.mtimeMs, () => null);
  if (lockedAt === null || Date.now() - lockedAt <= stale) return false;
  await rm(lockDir, { recursive: true, force: true });
  return tryLock(lockDir, stale);
}
