import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { exists, ensureDir, ensurePrivateDir, removeDir, moveDir, copyDir, atomicWriteFile } from "../utils/fs.js";
import { getStoreHistoryPath, getHistoryEntryPath, getStoreEntryPath, getStorePackagePath } from "../utils/paths.js";
import { consola } from "../utils/console.js";
import { withFileLock } from "../utils/lockfile.js";
import { isDryRun, verbose } from "../utils/logger.js";
import type { KnarrMeta, HistoryEntry } from "../types.js";
import { parseJson } from "../utils/json.js";
import { isBuildId, isKnarrMeta } from "../utils/validators.js";
import { publishTempDir, publishTempDirStartedAt } from "./store.js";

/** Read and validate a .knarr-meta.json file. Throws when it is missing or malformed. */
async function readMetaFile(metaPath: string): Promise<KnarrMeta> {
  const meta = parseJson(await readFile(metaPath, "utf-8"));
  if (!isKnarrMeta(meta)) throw new Error(`Invalid build metadata: ${metaPath}`);
  return meta;
}

const DEFAULT_HISTORY_LIMIT = 3;

/**
 * Capture the current store entry as a history entry before it gets replaced.
 * Moves the old package/ and .knarr-meta.json into history/<buildId>/.
 */
export async function captureHistory(
  name: string,
  version: string,
  oldEntryDir: string,
  historyLimit?: number
): Promise<void> {
  // Read meta to get buildId
  const metaPath = join(oldEntryDir, ".knarr-meta.json");
  let meta: KnarrMeta;
  try {
    meta = await readMetaFile(metaPath);
  } catch {
    verbose(`[history] Could not read meta from ${metaPath}, skipping history capture`);
    return;
  }

  const buildId = meta.buildId;
  if (!buildId) {
    verbose(`[history] No buildId in meta, skipping history capture`);
    return;
  }

  const historyDir = getStoreHistoryPath(name, version);
  const entryDir = getHistoryEntryPath(name, version, buildId);

  const limit = resolveHistoryLimit(historyLimit);
  const historyMeta = JSON.stringify({ ...meta, replacedAt: new Date().toISOString() }, null, 2);

  if (await exists(entryDir)) {
    await atomicWriteFile(join(entryDir, ".knarr-meta.json"), historyMeta);
    verbose(`[history] Build ${buildId} already in history, marked it as just replaced`);
    await pruneHistory(name, version, limit);
    return;
  }

  await ensureDir(historyDir);

  // Move the old entry into history/<buildId>/
  // We move the entire old entry dir contents (package/ + .knarr-meta.json)
  const tmpHistoryEntry = publishTempDir(entryDir, "tmp");
  try {
    await ensureDir(tmpHistoryEntry);

    // Move package/ dir
    const oldPkgDir = join(oldEntryDir, "package");
    if (await exists(oldPkgDir)) {
      await moveDir(oldPkgDir, join(tmpHistoryEntry, "package"));
    }

    // Copy meta
    await atomicWriteFile(
      join(tmpHistoryEntry, ".knarr-meta.json"),
      historyMeta
    );

    await moveDir(tmpHistoryEntry, entryDir);
    verbose(`[history] Captured build ${buildId} to history`);
  } catch (err) {
    consola.warn(
      `Could not keep build ${buildId} of ${name}@${version} in history: ${err instanceof Error ? err.message : String(err)}`
    );
    await removeDir(tmpHistoryEntry);
  }

  await pruneHistory(name, version, limit);
}

/**
 * List all history entries for a package, newest replacedAt first, then newest publishedAt.
 */
export async function listHistory(
  name: string,
  version: string
): Promise<HistoryEntry[]> {
  const historyDir = getStoreHistoryPath(name, version);
  if (!(await exists(historyDir))) return [];

  let entries: string[];
  try {
    entries = await readdir(historyDir);
  } catch {
    return [];
  }

  const result: HistoryEntry[] = [];
  for (const buildId of entries) {
    if (!isBuildId(buildId)) continue;
    const entryDir = join(historyDir, buildId);
    const metaPath = join(entryDir, ".knarr-meta.json");
    try {
      const meta = await readMetaFile(metaPath);
      result.push({
        buildId: meta.buildId ?? buildId,
        contentHash: meta.contentHash,
        publishedAt: meta.publishedAt,
        replacedAt: meta.replacedAt ?? meta.publishedAt,
        sourcePath: meta.sourcePath,
        packageDir: join(entryDir, "package"),
      });
    } catch {
      // skip unreadable entries
    }
  }

  // Sort newest first
  const time = (iso: string): number => new Date(iso).getTime();
  result.sort(
    (a, b) => time(b.replacedAt) - time(a.replacedAt) || time(b.publishedAt) - time(a.publishedAt)
  );
  return result;
}

/**
 * Get a specific history entry by buildId.
 */
export async function getHistoryEntry(
  name: string,
  version: string,
  buildId: string
): Promise<HistoryEntry | null> {
  const entryDir = getHistoryEntryPath(name, version, buildId);
  const metaPath = join(entryDir, ".knarr-meta.json");

  try {
    const meta = await readMetaFile(metaPath);
    return {
      buildId: meta.buildId ?? buildId,
      contentHash: meta.contentHash,
      publishedAt: meta.publishedAt,
      replacedAt: meta.replacedAt ?? meta.publishedAt,
      sourcePath: meta.sourcePath,
      packageDir: join(entryDir, "package"),
    };
  } catch {
    return null;
  }
}

/** Run `fn` as the only writer of a store entry, after undoing a swap that a killed process left half done. */
export async function withStoreEntryLock<T>(name: string, version: string, fn: () => Promise<T>): Promise<T> {
  const storeEntryDir = getStoreEntryPath(name, version);
  return withFileLock(
    storeEntryDir + ".lock",
    async () => {
      await recoverInterruptedSwap(storeEntryDir);
      return fn();
    },
    { staleMs: 60_000, waitMs: 180_000 }
  );
}

async function recoverInterruptedSwap(storeEntryDir: string): Promise<void> {
  if (await exists(storeEntryDir)) return;
  const siblings = await readdir(dirname(storeEntryDir)).catch(() => []);
  const newest = siblings
    .filter((dir) => dir.startsWith(`${basename(storeEntryDir)}.old-`) && publishTempDirStartedAt(dir) !== null)
    .sort((a, b) => Number(publishTempDirStartedAt(b)) - Number(publishTempDirStartedAt(a)))
    .at(0);
  if (newest === undefined) return;
  verbose(`[store] Putting back ${newest}, left by an interrupted swap`);
  await moveDir(join(dirname(storeEntryDir), newest), storeEntryDir);
}

/**
 * Make a staged build the current one and keep the replaced build in history.
 * Call it inside `withStoreEntryLock`. A failed swap leaves the store entry as it was.
 */
export async function swapStoreEntry(
  name: string,
  version: string,
  staged: { dir: string; buildId: string },
  historyLimit?: number
): Promise<void> {
  const limit = resolveHistoryLimit(historyLimit);
  const storeEntryDir = getStoreEntryPath(name, version);
  const oldDir = publishTempDir(storeEntryDir, "old");
  const oldHistoryDir = join(oldDir, "history");
  const hadOld = await exists(storeEntryDir);

  try {
    if (hadOld) await moveDir(storeEntryDir, oldDir);
    await moveDir(staged.dir, storeEntryDir);
    if (await exists(oldHistoryDir)) await moveDir(oldHistoryDir, getStoreHistoryPath(name, version));
  } catch (err) {
    if (await exists(oldDir)) {
      await removeDir(storeEntryDir);
      await moveDir(oldDir, storeEntryDir);
    }
    throw err;
  }

  if (!hadOld || isDryRun()) return;
  try {
    await removeDir(getHistoryEntryPath(name, version, staged.buildId));
    const oldBuildId = (await readMetaFile(join(oldDir, ".knarr-meta.json")).catch(() => null))?.buildId;
    if (oldBuildId !== staged.buildId) await captureHistory(name, version, oldDir, limit);
    await removeDir(oldDir);
  } catch (err) {
    consola.warn(
      `${name}@${version} was replaced, but its build history was not updated: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Restore a history entry as the current store entry. The returned entry's
 * `packageDir` is where its files are now.
 */
export async function restoreHistoryEntry(
  name: string,
  version: string,
  buildId: string,
  historyLimit?: number
): Promise<HistoryEntry | null> {
  return withStoreEntryLock(name, version, async () => {
    const entry = await getHistoryEntry(name, version, buildId);
    if (!entry) return null;
    if (!(await exists(entry.packageDir))) {
      throw new Error(`History entry ${buildId} is missing its package directory`);
    }

    const historyMeta = await readMetaFile(join(getHistoryEntryPath(name, version, buildId), ".knarr-meta.json"));
    const stagedDir = publishTempDir(getStoreEntryPath(name, version), "tmp");
    try {
      await ensurePrivateDir(stagedDir);
      await copyDir(entry.packageDir, join(stagedDir, "package"));
      await atomicWriteFile(
        join(stagedDir, ".knarr-meta.json"),
        JSON.stringify({ ...historyMeta, activatedAt: new Date().toISOString(), replacedAt: undefined }, null, 2)
      );
      await swapStoreEntry(name, version, { dir: stagedDir, buildId }, historyLimit);
    } catch (err) {
      await removeDir(stagedDir);
      throw err;
    }

    verbose(`[history] Restored build ${buildId} as current`);
    return { ...entry, packageDir: isDryRun() ? entry.packageDir : getStorePackagePath(name, version) };
  });
}

/**
 * Prune history entries to keep only the most recent `limit` entries.
 */
export async function pruneHistory(
  name: string,
  version: string,
  limit: number
): Promise<number> {
  if (limit < 0) return 0;

  const entries = await listHistory(name, version);
  if (entries.length <= limit) return 0;

  const toRemove = entries.slice(limit);
  let removed = 0;
  for (const entry of toRemove) {
    const entryDir = getHistoryEntryPath(name, version, entry.buildId);
    try {
      await removeDir(entryDir);
      removed++;
      verbose(`[history] Pruned old build ${entry.buildId}`);
    } catch {
      // skip
    }
  }
  return removed;
}

/** Resolve the effective history limit from config or default. Throws for anything but a whole number of 0 or more. */
export function resolveHistoryLimit(configValue?: number): number {
  const limit = configValue ?? DEFAULT_HISTORY_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`historyLimit must be a whole number of 0 or more, got ${String(limit)}`);
  }
  return limit;
}
