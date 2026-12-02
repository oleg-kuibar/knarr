import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { defineCommand } from "citty";
import { consola } from "../utils/console.js";
import {
  readConsumersRegistrySafe,
  readConsumerState,
  cleanStaleConsumers,
  RegistryWriteRefusedError,
} from "../core/tracker.js";
import { withStoreEntryLock } from "../core/history.js";
import {
  activatedAt,
  getStoreEntry,
  isOnlyCopyOfEntry,
  listStoreEntries,
  publishTempDirStartedAt,
  removeStoreEntry,
} from "../core/store.js";
import type { StoreEntry } from "../types.js";
import { exists, removeDir, dirSize } from "../utils/fs.js";
import { formatBytes } from "../utils/format.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { getStoreHistoryPath, getStorePath, normalizePath, samePath } from "../utils/paths.js";
import { Timer } from "../utils/timer.js";

const RECENT_MS = 5 * 60 * 1000;

export interface CleanOutput {
  removedConsumerCount: number;
  removedPackageCount: number;
  removedEntryCount: number;
  removedOrphanCount: number;
  reclaimedBytes: number;
  elapsed: number;
}

interface References {
  entries: Set<string>;
  /** Packages registered to a consumer whose state cannot be read, so any version may be linked. */
  packages: Set<string>;
  unreadableConsumerCount: number;
}

async function findReferences(): Promise<References> {
  const { registry, problem } = await readConsumersRegistrySafe();
  if (problem) throw new RegistryWriteRefusedError(problem);

  const states = await Promise.all(
    [...new Set(Object.values(registry).flat())].map(async (path) => ({ path, ...(await readConsumerState(path)) }))
  );
  const entries = states
    .filter(({ reliable }) => reliable)
    .flatMap(({ state }) => Object.entries(state.links).map(([name, link]) => `${name}@${link.version}`));
  const unreadable = states.filter(({ reliable }) => !reliable).map(({ path }) => normalizePath(path));
  const packages = Object.entries(registry)
    .filter(([, consumers]) => consumers.some((c) => unreadable.some((path) => samePath(path, normalizePath(c)))))
    .map(([name]) => name);
  return { entries: new Set(entries), packages: new Set(packages), unreadableConsumerCount: unreadable.length };
}

function reasonToKeep(entry: StoreEntry, references: References): string | null {
  if (references.entries.has(`${entry.name}@${entry.version}`)) return "linked";
  if (references.packages.has(entry.name)) return "registered to a consumer with unreadable state";
  return Date.now() - activatedAt(entry.meta) < RECENT_MS ? "published" : null;
}

export default defineCommand({
  meta: {
    name: "clean",
    description:
      "Remove unreferenced store entries and stale consumer registrations",
  },
  args: {
    yes: {
      type: "boolean",
      alias: "y",
      description: "Skip confirmation prompts",
      default: false,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    const timer = new Timer();

    // 1. Clean stale consumers (directories that no longer exist)
    consola.start("Checking consumer registrations...");
    const { removedConsumerCount, removedPackageCount } = await cleanStaleConsumers();
    if (removedConsumerCount > 0) {
      consola.success(
        `Removed ${removedConsumerCount} stale consumer registration(s) across ${removedPackageCount} package(s)`
      );
    }

    // 2. Collect all referenced name@version pairs from live consumers
    const references = await findReferences();
    if (references.unreadableConsumerCount > 0) {
      consola.warn(
        `${references.unreadableConsumerCount} consumer(s) have corrupt state; their store entries will be preserved`
      );
      verbose(`[clean] Protected packages (corrupt state): ${[...references.packages].join(", ")}`);
    }

    verbose(`[clean] Referenced entries: ${[...references.entries].join(", ") || "(none)"}`);

    // 3. Find unreferenced store entries
    const storeEntries = await listStoreEntries();
    const entriesToRemove: typeof storeEntries = [];

    for (const entry of storeEntries) {
      const reason = reasonToKeep(entry, references);
      if (reason === null) entriesToRemove.push(entry);
      else verbose(`[clean] Keeping ${entry.name}@${entry.version}: ${reason}`);
    }

    // 4. Find orphaned temp/old directories
    const orphanDirs: string[] = [];
    const storePath = getStorePath();
    const collectTempDirs = async (parent: string): Promise<void> => {
      if (!(await exists(parent))) return;
      for (const dir of await readdir(parent, { withFileTypes: true })) {
        const startedAt = dir.isDirectory() ? publishTempDirStartedAt(dir.name) : null;
        if (startedAt === null) continue;
        const age = Date.now() - startedAt;
        if (age < RECENT_MS) {
          verbose(`[clean] Skipping recent temp directory: ${dir.name} (${Math.round(age / 1000)}s old)`);
          continue;
        }
        if (await isOnlyCopyOfEntry(join(parent, dir.name))) {
          verbose(`[clean] Keeping ${dir.name}: the next publish or rollback puts this build back`);
          continue;
        }
        orphanDirs.push(join(parent, dir.name));
      }
    };
    await collectTempDirs(storePath);
    const removedKeys = new Set(entriesToRemove.map((entry) => `${entry.name}@${entry.version}`));
    for (const entry of storeEntries) {
      if (removedKeys.has(`${entry.name}@${entry.version}`)) continue;
      await collectTempDirs(getStoreHistoryPath(entry.name, entry.version));
    }

    // Confirm before deleting
    const totalToRemove = entriesToRemove.length + orphanDirs.length;
    if (totalToRemove > 0 && !args.yes) {
      const parts: string[] = [];
      if (entriesToRemove.length > 0) {
        parts.push(`${entriesToRemove.length} unreferenced store entry(ies)`);
      }
      if (orphanDirs.length > 0) {
        parts.push(`${orphanDirs.length} orphaned temp directory(ies)`);
      }
      const confirmed = await consola.prompt(
        `Remove ${parts.join(" and ")}?`,
        { type: "confirm" }
      );
      if (!confirmed || typeof confirmed === "symbol") {
        consola.info("Cancelled");
        output({
          removedConsumerCount,
          removedPackageCount,
          removedEntryCount: 0,
          removedOrphanCount: 0,
          reclaimedBytes: 0,
          elapsed: timer.elapsedMs(),
        } satisfies CleanOutput);
        return;
      }
    }

    // Measure sizes before removal
    let reclaimedBytes = 0;
    const entrySizes = await Promise.all(
      entriesToRemove.map((entry) => dirSize(entry.packageDir))
    );
    const orphanSizes = await Promise.all(orphanDirs.map((dir) => dirSize(dir)));

    // Remove unreferenced entries
    let removedEntryCount = 0;
    for (const [i, entry] of entriesToRemove.entries()) {
      const key = `${entry.name}@${entry.version}`;
      const reason = await withStoreEntryLock(entry.name, entry.version, async () => {
        const current = await getStoreEntry(entry.name, entry.version);
        const keep = current && reasonToKeep(current, await findReferences());
        if (!keep) await removeStoreEntry(entry.name, entry.version);
        return keep;
      });
      if (reason) {
        consola.info(`Kept ${key}: ${reason} while clean ran`);
        continue;
      }
      verbose(`[clean] Removed unreferenced store entry: ${key}`);
      reclaimedBytes += entrySizes[i] ?? 0;
      removedEntryCount++;
    }
    if (removedEntryCount > 0) {
      consola.success(`Removed ${removedEntryCount} unreferenced store entry(ies)`);
    }

    // Remove orphaned directories
    let removedOrphanCount = 0;
    for (const [i, orphanDir] of orphanDirs.entries()) {
      verbose(`[clean] Removing orphaned directory: ${orphanDir}`);
      await removeDir(orphanDir);
      reclaimedBytes += orphanSizes[i] ?? 0;
      removedOrphanCount++;
    }
    if (removedOrphanCount > 0) {
      consola.success(`Removed ${removedOrphanCount} orphaned temp directory(ies)`);
    }

    if (removedConsumerCount === 0 && removedEntryCount === 0 && removedOrphanCount === 0) {
      consola.info("Store is clean; no stale entries or registrations found");
    }

    const reclaimedTag = reclaimedBytes > 0 ? ` (reclaimed ${formatBytes(reclaimedBytes)})` : "";
    consola.info(`Clean complete in ${timer.elapsed()}${reclaimedTag}`);
    output({
      removedConsumerCount,
      removedPackageCount,
      removedEntryCount,
      removedOrphanCount,
      reclaimedBytes,
      elapsed: timer.elapsedMs(),
    } satisfies CleanOutput);

    if (isDryRun()) printDryRunReport();
  },
});
