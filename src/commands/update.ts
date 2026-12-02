import { defineCommand } from "citty";
import { resolve } from "node:path";
import { consola } from "../utils/console.js";
import pLimit from "../utils/concurrency.js";
import { readConsumerState, addLink, registerConsumer, unreliableStateMessage, warnOnRefusedRegistryWrite, withLinkLock } from "../core/tracker.js";
import { findStoreEntry } from "../core/store.js";
import { inject, refreshBackupFromInstall } from "../core/injector.js";
import { Timer } from "../utils/timer.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { errorWithSuggestion } from "../utils/errors.js";
import { UserError } from "../utils/user-error.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import { warnVersionMismatch } from "../utils/validators.js";
import { writeRestoreScript } from "../utils/init-helpers.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import type { LinkEntry } from "../types.js";

const updateLimit = pLimit(4);

export interface UpdateOutput {
  updated: number;
  skipped: number;
  missing: number;
  failed: number;
  elapsed: number;
}

export default defineCommand({
  meta: {
    name: "update",
    description: "Pull latest versions from the store for linked packages",
  },
  args: {
    package: {
      type: "positional",
      description: "Package name to update (default: all linked)",
      required: false,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    const timer = new Timer();
    const consumerPath = resolve(".");
    const read = await readConsumerState(consumerPath);
    if (!read.reliable) {
      errorWithSuggestion(unreliableStateMessage(consumerPath, read.reason));
      output({ updated: 0, skipped: 0, missing: 0, failed: 0, elapsed: timer.elapsedMs() } satisfies UpdateOutput);
      process.exitCode = 1;
      return;
    }
    const projectPackageManager = await inspectProjectPackageManager(
      consumerPath
    );
    const currentPackageManager = projectPackageManager.resolve();
    if (!currentPackageManager.nodeModulesCompatible) {
      throw new UserError(currentPackageManager.incompatibilityReason);
    }
    const links = Object.entries(read.state.links);
    const toUpdate = args.package
      ? links.filter(([name]) => name === args.package)
      : links;

    if (args.package && toUpdate.length === 0) {
      errorWithSuggestion(`Package "${args.package}" is not linked in this project. Run 'knarr list' to see linked packages.`);
      output({ updated: 0, skipped: 0, missing: 0, failed: 0, elapsed: timer.elapsedMs() } satisfies UpdateOutput);
      process.exitCode = 1;
      return;
    }

    if (links.length === 0) {
      consola.info("No linked packages in this project");
      output({ updated: 0, skipped: 0, missing: 0, failed: 0, elapsed: timer.elapsedMs() } satisfies UpdateOutput);
      return;
    }

    let updated = 0;
    let skipped = 0;
    let missing = 0;
    let failed = 0;

    const results = await Promise.all(
      toUpdate.map(([packageName]) =>
        updateLimit(() => withLinkLock(consumerPath, packageName, async (locked) => {
          if (!locked.reliable) {
            consola.warn(unreliableStateMessage(consumerPath, locked.reason));
            return "failed" as const;
          }
          const link = locked.state.links[packageName];
          if (!link) {
            verbose(`[update] ${packageName} was unlinked meanwhile, skipping`);
            return "skipped" as const;
          }
          await registerConsumer(packageName, consumerPath).catch(warnOnRefusedRegistryWrite);
          // Find the latest store entry for this package
          const entry = await findStoreEntry(packageName);
          if (!entry) {
            consola.warn(`Store entry missing for ${packageName}. Re-publish it.`);
            return "missing" as const;
          }

          const packageManager = projectPackageManager.resolve(
            link.packageManager
          ).packageManager;
          const packageManagerChanged = packageManager !== link.packageManager;

          // Check if content hash has changed
          if (entry.meta.contentHash === link.contentHash && !packageManagerChanged) {
            verbose(`[update] ${packageName}@${entry.version} already up to date`);
            return "skipped" as const;
          }

          try {
            const backedUp = await refreshBackupFromInstall(
              consumerPath,
              entry,
              packageManager,
              link
            );
            if (!link.marked) await writeRestoreScript(consumerPath);
            // Inject the updated version
            const result = await inject(entry, consumerPath, packageManager);

            // Update link entry
            const updatedLink: LinkEntry = {
              ...link,
              backupExists: link.backupExists || backedUp,
              version: entry.version,
              contentHash: result.entry.meta.contentHash,
              buildId: result.entry.meta.buildId ?? "",
              linkedAt: new Date().toISOString(),
              packageManager,
              marked: true,
            };
            await addLink(consumerPath, packageName, updatedLink);

            await warnVersionMismatch(consumerPath, packageName, entry.version);

            consola.success(
              isDryRun()
                ? `[dry-run] Would update ${packageName}@${entry.version} (${result.copied} files would change)`
                : `Updated ${packageName}@${entry.version} (${result.copied} files changed)`
            );
            return "updated" as const;
          } catch (err) {
            consola.warn(
              `Failed to update ${packageName}: ${err instanceof Error ? err.message : String(err)}`
            );
            return "failed" as const;
          }
        }))
      )
    );

    for (const r of results) {
      if (r === "updated") updated++;
      else if (r === "skipped") skipped++;
      else if (r === "missing") missing++;
      else failed++;
    }

    const parts = [`${updated} ${isDryRun() ? "to update" : "updated"}`, `${skipped} unchanged`];
    if (missing > 0) parts.push(`${missing} missing`);
    if (failed > 0) parts.push(`${failed} failed`);
    consola.info(`Update complete: ${parts.join(", ")} in ${timer.elapsed()}`);
    output({ updated, skipped, missing, failed, elapsed: timer.elapsedMs() } satisfies UpdateOutput);
    if (isDryRun()) printDryRunReport();
    if (missing > 0 || failed > 0) process.exitCode = 1;
  },
});
