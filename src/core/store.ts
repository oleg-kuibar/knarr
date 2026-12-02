import { readFile, readdir } from "node:fs/promises";
import { consola } from "../utils/console.js";
import type { KnarrMeta, StoreEntry } from "../types.js";
import {
  getStorePath,
  getStoreEntryPath,
  getStorePackagePath,
  getStoreMetaPath,
  decodePackageName,
} from "../utils/paths.js";
import { exists, moveDir, removeDir, isNodeError } from "../utils/fs.js";
import { isKnarrMeta, validatePackageIdentity } from "../utils/validators.js";
import { parseJson } from "../utils/json.js";
import { isDryRun } from "../utils/logger.js";

/** Read the .knarr-meta.json for a store entry */
export async function readMeta(
  name: string,
  version: string
): Promise<KnarrMeta | null> {
  const metaPath = getStoreMetaPath(name, version);
  try {
    const content = await readFile(metaPath, "utf-8");
    const parsed = parseJson(content);
    if (!isKnarrMeta(parsed)) {
      consola.warn(`Invalid metadata for ${name}@${version}, ignoring`);
      return null;
    }
    return parsed;
  } catch (err) {
    if (isNodeError(err) && err.code !== "ENOENT") {
      consola.warn(`Failed to read metadata for ${name}@${version}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}

/** Get a store entry if it exists */
export async function getStoreEntry(
  name: string,
  version: string
): Promise<StoreEntry | null> {
  const packageDir = getStorePackagePath(name, version);
  const meta = await readMeta(name, version);
  if (!meta) return null;
  if (!(await exists(packageDir))) return null;
  return { name, version, packageDir, meta };
}

/** When a build last became the current one of its version. Entries written by older versions only know when it was published. */
export function activatedAt(meta: KnarrMeta): number {
  return new Date(meta.activatedAt ?? meta.publishedAt).getTime();
}

/** Find a store entry by name (any version). Returns the version last published or rolled back. */
export async function findStoreEntry(
  name: string
): Promise<StoreEntry | null> {
  const matching = (await listStoreEntries()).filter((e) => e.name === name);
  if (matching.length === 0) return null;
  return matching.reduce((latest, entry) =>
    activatedAt(entry.meta) > activatedAt(latest.meta) ? entry : latest
  );
}

const PUBLISH_TEMP_SUFFIX = /\.(?:tmp-\d+|old|restore-old-\d+)-(\d{13})$/;

export function publishTempDir(finalDir: string, kind: "tmp" | "old"): string {
  const owner = kind === "tmp" ? `tmp-${process.pid}` : "old";
  return `${finalDir}.${owner}-${Date.now()}`;
}

export function publishTempDirStartedAt(dirName: string): number | null {
  const startedAt = PUBLISH_TEMP_SUFFIX.exec(dirName)?.[1];
  return startedAt === undefined ? null : Number(startedAt);
}

export async function isOnlyCopyOfEntry(storeDirPath: string): Promise<boolean> {
  const entryDir = storeDirPath.replace(/\.old-\d{13}$/, "");
  return entryDir !== storeDirPath && !(await exists(entryDir));
}

function parseStoreDirName(dirName: string): { name: string; version: string } | null {
  if (publishTempDirStartedAt(dirName) !== null) return null;
  const atIdx = dirName.lastIndexOf("@");
  if (atIdx <= 0) return null;
  const name = decodePackageName(dirName.slice(0, atIdx));
  const version = dirName.slice(atIdx + 1);
  try {
    validatePackageIdentity(name, version);
  } catch {
    return null;
  }
  return { name, version };
}

/** List all entries in the store */
export async function listStoreEntries(): Promise<StoreEntry[]> {
  const storePath = getStorePath();
  if (!(await exists(storePath))) return [];

  const dirs = await readdir(storePath, { withFileTypes: true });
  const results = await Promise.all(
    dirs.map(async (dir) => {
      const identity = dir.isDirectory() ? parseStoreDirName(dir.name) : null;
      if (!identity) return null;
      const { name, version } = identity;
      const meta = await readMeta(name, version);
      if (!meta) return null;
      return {
        name,
        version,
        packageDir: getStorePackagePath(name, version),
        meta,
      } satisfies StoreEntry;
    })
  );

  return results.filter((r): r is StoreEntry => r !== null);
}

/** Remove a store entry. Call it inside `withStoreEntryLock`. A kill partway leaves a temp directory, never half an entry. */
export async function removeStoreEntry(
  name: string,
  version: string
): Promise<void> {
  const entryDir = getStoreEntryPath(name, version);
  if (isDryRun()) return removeDir(entryDir);
  if (!(await exists(entryDir))) return;
  const discarded = publishTempDir(entryDir, "tmp");
  await moveDir(entryDir, discarded);
  await removeDir(discarded);
}
