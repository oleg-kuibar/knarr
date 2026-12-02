import { mkdir, stat, rm, utimes } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { consola } from "./console.js";
import { ensureDir, isNodeError } from "./fs.js";
import { isDryRun } from "./logger.js";
import { recordMutation } from "./dry-run.js";

const DEFAULTS = {
  wait: 2500,
  minTimeout: 100,
  maxTimeout: 1000,
  factor: 2,
  stale: 30000,
};

const WAIT_NOTICE_MS = 2000;

const DELETE_PENDING_DELAYS_MS = [1, 5, 10, 20, 40, 80, 160, 300, 400];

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

  await ensureDir(dirname(filePath));

  const lockDir = filePath + ".lk";
  const stale = lockOptions?.staleMs ?? DEFAULTS.stale;
  const wait = lockOptions?.waitMs ?? DEFAULTS.wait;
  const startedAt = Date.now();
  const deadline = startedAt + wait;
  let noticed = false;

  for (let attempt = 0; !(await tryLock(lockDir, stale)); attempt++) {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) {
      throw new Error(
        `Failed to acquire lock after waiting ${Math.round(wait / 1000)}s. Another Knarr process may be running. If this persists, delete ${lockDir} and retry.`,
      );
    }
    if (!noticed && Date.now() - startedAt >= WAIT_NOTICE_MS) {
      noticed = true;
      consola.warn(`Waiting for another Knarr process, or one that was stopped, to release ${lockDir}`);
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
  if (await makeDir(lockDir)) return true;
  if (!(await isStale(lockDir, stale))) return false;

  const takeover = `${lockDir}.takeover`;
  if (!(await makeDir(takeover))) {
    if (await isStale(takeover, stale)) await rm(takeover, { recursive: true, force: true });
    return false;
  }
  try {
    if (await isStale(lockDir, stale)) await rm(lockDir, { recursive: true, force: true });
  } finally {
    await rm(takeover, { recursive: true, force: true });
  }
  return makeDir(lockDir);
}

async function makeDir(dir: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(dir);
      return true;
    } catch (err) {
      if (!isNodeError(err)) throw err;
      if (err.code === "EEXIST") return false;
      // Windows refuses to create a directory while another process is still deleting it.
      const retryDelay = DELETE_PENDING_DELAYS_MS[attempt];
      if (process.platform !== "win32" || err.code !== "EPERM" || retryDelay === undefined) throw err;
      await sleep(retryDelay);
    }
  }
}

async function isStale(dir: string, stale: number): Promise<boolean> {
  const modifiedAt = await stat(dir).then((s) => s.mtimeMs, () => null);
  return modifiedAt !== null && Date.now() - modifiedAt > stale;
}
