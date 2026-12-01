import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, ensureDir, removeDir, moveDir, atomicWriteFile } from "../utils/fs.js";
import { getStoreHistoryPath, getHistoryEntryPath, getStoreEntryPath } from "../utils/paths.js";
import { verbose } from "../utils/logger.js";
import type { KnarrMeta, HistoryEntry } from "../types.js";
import { parseJson } from "../utils/json.js";
import { isBuildId, isKnarrMeta } from "../utils/validators.js";
import { publishTempDir } from "./store.js";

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

  const limit = historyLimit ?? DEFAULT_HISTORY_LIMIT;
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
    verbose(`[history] Failed to capture history: ${err instanceof Error ? err.message : String(err)}`);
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

/**
 * Restore a history entry as the current store entry.
 * Moves the history entry back to the main store position.
 */
export async function restoreHistoryEntry(
  name: string,
  version: string,
  buildId: string,
  historyLimit?: number
): Promise<HistoryEntry | null> {
  const entry = await getHistoryEntry(name, version, buildId);
  if (!entry) return null;

  const storeEntryDir = getStoreEntryPath(name, version);
  const historyEntryDir = getHistoryEntryPath(name, version, buildId);

  const historyPkg = join(historyEntryDir, "package");
  const historyMeta = join(historyEntryDir, ".knarr-meta.json");

  // Read the history meta first (before any mutations) so failure is clean
  const metaContent = JSON.stringify({ ...(await readMetaFile(historyMeta)), replacedAt: undefined }, null, 2);

  const storePkg = join(storeEntryDir, "package");
  const storeMeta = join(storeEntryDir, ".knarr-meta.json");
  if (!(await exists(historyPkg))) {
    throw new Error(`History entry ${buildId} is missing its package directory`);
  }

  const currentMetaContent = await readFile(storeMeta, "utf-8").catch(() => null);
  const oldEntryDir = storeEntryDir + `.restore-old-${process.pid}-${Date.now()}`;
  const oldPkg = join(oldEntryDir, "package");
  let stagedOld = false;
  let historyMovedToStore = false;

  try {
    if ((await exists(storePkg)) || currentMetaContent) {
      await ensureDir(oldEntryDir);
      if (await exists(storePkg)) {
        await moveDir(storePkg, oldPkg);
      }
      if (currentMetaContent) {
        await atomicWriteFile(join(oldEntryDir, ".knarr-meta.json"), currentMetaContent);
      }
      stagedOld = true;
    }

    await moveDir(historyPkg, storePkg);
    historyMovedToStore = true;
    await atomicWriteFile(storeMeta, metaContent);

    // Clean up history entry (package/ was moved, only meta remains)
    await removeDir(historyEntryDir);

    if (stagedOld) {
      try {
        await captureHistory(name, version, oldEntryDir, historyLimit);
      } finally {
        await removeDir(oldEntryDir);
      }
    }
  } catch (err) {
    // Preserve both sides when a restore fails mid-swap.
    if (historyMovedToStore && (await exists(storePkg))) {
      await ensureDir(historyEntryDir);
      await moveDir(storePkg, historyPkg);
    } else if (stagedOld && (await exists(storePkg))) {
      await removeDir(storePkg);
    }
    if (stagedOld && (await exists(oldPkg))) {
      await moveDir(oldPkg, storePkg);
    }
    if (currentMetaContent) {
      await atomicWriteFile(storeMeta, currentMetaContent);
    }
    await removeDir(oldEntryDir);
    throw err;
  }

  verbose(`[history] Restored build ${buildId} as current`);
  return entry;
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

/**
 * Remove all history for a package.
 */
export async function clearHistory(
  name: string,
  version: string
): Promise<void> {
  const historyDir = getStoreHistoryPath(name, version);
  if (await exists(historyDir)) {
    await removeDir(historyDir);
  }
}

/** Resolve the effective history limit from config or default */
export function resolveHistoryLimit(configValue?: number): number {
  return configValue ?? DEFAULT_HISTORY_LIMIT;
}
