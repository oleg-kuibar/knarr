import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { consola } from "./console.js";
import { removeDir, exists, resolvesInside } from "./fs.js";
import { detectAllBundlers } from "./bundler-detect.js";
import type { BundlerInfo, BundlerType } from "./bundler-detect.js";
import { isDryRun, verbose } from "./logger.js";
import { recordMutation } from "./dry-run.js";
import { objectField, readJsonObject } from "./json.js";

const CACHE_DIRS: Partial<Record<NonNullable<BundlerType>, string[]>> = {
  next: [".next/cache", ".next/dev/cache/webpack"],
  webpack: ["node_modules/.cache"],
  rspack: ["node_modules/.cache/rspack"],
};

const VITE_CACHE_ROOTS = [join("node_modules", ".vite"), join(".angular", "cache"), join("node_modules", ".cache", "storybook")];
const VITE_METADATA_FILE = "_metadata.json";
const VITE_METADATA_ID_FIELDS = ["optimized", "chunks", "discovered"];
const VITE_CACHE_MAX_DEPTH = 5;

/** Per-consumer cache of detected bundlers to avoid redundant fs checks */
const bundlerCache = new Map<string, BundlerInfo[]>();

/** Reset the bundler detection cache (for testing) */
export function resetBundlerDetectionCache(): void {
  bundlerCache.clear();
}

export async function invalidateBundlerCache(
  consumerPath: string,
  packageName: string
): Promise<number> {
  let bundlers = bundlerCache.get(consumerPath);
  if (!bundlers) {
    bundlers = await detectAllBundlers(consumerPath);
    bundlerCache.set(consumerPath, bundlers);
  }

  let invalidated = 0;
  for (const bundler of bundlers) {
    if (!bundler.type) continue;
    const dirs = CACHE_DIRS[bundler.type];
    if (!dirs) continue;

    for (const dir of dirs) {
      const cacheDir = join(consumerPath, dir);
      if (!(await exists(cacheDir))) continue;
      if (!(await staysInProject(consumerPath, dirname(cacheDir)))) {
        consola.warn(
          `${dir} is reached through a link that leaves the project, so Knarr is not clearing it. Delete it yourself if the app serves an old build.`
        );
        continue;
      }
      if (await removeCacheDir(cacheDir, bundler.type)) invalidated++;
    }
  }

  for (const cacheDir of await findViteDepCaches(consumerPath, packageName)) {
    if (await removeCacheDir(cacheDir, "vite")) invalidated++;
  }
  return invalidated;
}

async function staysInProject(consumerPath: string, dir: string): Promise<boolean> {
  return (await resolvesInside(consumerPath, dir)) || resolvesInside(join(consumerPath, "node_modules"), dir);
}

async function removeCacheDir(cacheDir: string, bundler: string): Promise<boolean> {
  if (isDryRun()) {
    verbose(`[dry-run] would invalidate ${bundler} cache: ${cacheDir}`);
    recordMutation({ type: "cache-invalidate", path: cacheDir });
    return false;
  }
  try {
    await removeDir(cacheDir);
    verbose(`[inject] Invalidated ${bundler} cache: ${cacheDir}`);
    return true;
  } catch {
    verbose(`[inject] Could not clear ${bundler} cache: ${cacheDir} (locked?)`);
    return false;
  }
}

async function findViteDepCaches(consumerPath: string, packageName: string): Promise<string[]> {
  const found: string[] = [];
  for (const root of VITE_CACHE_ROOTS) {
    const rootDir = join(consumerPath, root);
    if (!(await exists(rootDir)) || !(await staysInProject(consumerPath, rootDir))) continue;
    await collectViteDepCaches(rootDir, packageName, VITE_CACHE_MAX_DEPTH, found);
  }
  return found;
}

async function collectViteDepCaches(
  dir: string,
  packageName: string,
  depthLeft: number,
  found: string[]
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((entry) => entry.isFile() && entry.name === VITE_METADATA_FILE)) {
    if (await viteMetadataListsPackage(join(dir, VITE_METADATA_FILE), packageName)) found.push(dir);
    return;
  }
  if (depthLeft === 0) return;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await collectViteDepCaches(join(dir, entry.name), packageName, depthLeft - 1, found);
    }
  }
}

async function viteMetadataListsPackage(metadataPath: string, packageName: string): Promise<boolean> {
  let metadata;
  try {
    metadata = await readJsonObject(metadataPath);
  } catch {
    verbose(`[inject] Skipping unreadable Vite metadata: ${metadataPath}`);
    return false;
  }
  return VITE_METADATA_ID_FIELDS.some((field) => {
    const ids = objectField(metadata, field);
    return ids !== undefined &&
      Object.keys(ids).some((id) => id === packageName || id.startsWith(`${packageName}/`));
  });
}
