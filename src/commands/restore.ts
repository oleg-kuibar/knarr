import { defineCommand } from "citty";
import { resolve } from "node:path";
import { consola } from "../utils/console.js";
import pLimit from "../utils/concurrency.js";
import { readConsumerState, addLink, unreliableStateMessage, withLinkLock } from "../core/tracker.js";
import { errorWithSuggestion } from "../utils/errors.js";
import { UserError } from "../utils/user-error.js";
import { getStoreEntry } from "../core/store.js";
import { inject, refreshBackupFromInstall } from "../core/injector.js";
import { Timer } from "../utils/timer.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { writeRestoreScript } from "../utils/init-helpers.js";

const restoreLimit = pLimit(4);

export interface RestoreOutput {
  restored: number;
  failed: number;
  failedPackages: string[];
  elapsed: number;
}

export default defineCommand({
  meta: {
    name: "restore",
    description:
      "Re-inject all linked packages (use after npm install wipes overrides)",
  },
  args: {
    silent: {
      type: "boolean",
      description: "Suppress output when no packages are linked (for postinstall scripts)",
      default: false,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    const timer = new Timer();
    const consumerPath = resolve(".");
    const read = await readConsumerState(consumerPath);
    if (!read.reliable) {
      errorWithSuggestion(unreliableStateMessage(consumerPath, read.reason));
      output({ restored: 0, failed: 0, failedPackages: [], elapsed: timer.elapsedMs() } satisfies RestoreOutput);
      process.exitCode = 1;
      return;
    }

    // Check for Yarn PnP incompatibility
    const projectPackageManager = await inspectProjectPackageManager(
      consumerPath
    );
    const currentPackageManager = projectPackageManager.resolve();
    if (!currentPackageManager.nodeModulesCompatible) {
      throw new UserError(currentPackageManager.incompatibilityReason);
    }

    const links = Object.entries(read.state.links);
    if (links.length === 0) {
      if (!args.silent) {
        consola.info("No linked packages in this project");
      }
      output({ restored: 0, failed: 0, failedPackages: [], elapsed: timer.elapsedMs() } satisfies RestoreOutput);
      return;
    }

    // Keep the postinstall helper pointing at a CLI that exists. Only the local
    // script: never rewrite package.json here, since restore runs inside installs.
    await writeRestoreScript(consumerPath);

    let restored = 0;
    let failed = 0;

    const results = await Promise.all(
      links.map(([packageName]) =>
        restoreLimit(() => withLinkLock(consumerPath, packageName, async (locked) => {
          if (!locked.reliable) {
            consola.error(unreliableStateMessage(consumerPath, locked.reason));
            return { packageName, success: false };
          }
          const link = locked.state.links[packageName];
          if (!link) {
            verbose(`[restore] ${packageName} was unlinked meanwhile, skipping`);
            return null;
          }
          const entry = await getStoreEntry(packageName, link.version);
          if (!entry) {
            consola.warn(
              `Store entry missing for ${packageName}@${link.version}. Re-publish it.`
            );
            return { packageName, success: false };
          }

          try {
            const packageManager = projectPackageManager.resolve(
              link.packageManager
            ).packageManager;
            const backedUp = await refreshBackupFromInstall(consumerPath, entry, packageManager, link);
            const result = await inject(entry, consumerPath, packageManager);
            // Update state so contentHash and linkedAt stay current
            await addLink(consumerPath, packageName, {
              ...link,
              backupExists: link.backupExists || backedUp,
              contentHash: entry.meta.contentHash,
              buildId: entry.meta.buildId ?? "",
              linkedAt: new Date().toISOString(),
              packageManager,
              marked: true,
            });
            verbose(`[restore] ${packageName}@${link.version}: ${result.copied} files`);
            return { packageName, success: true, copied: result.copied };
          } catch (err) {
            consola.error(`Failed to restore ${packageName}: ${err instanceof Error ? err.message : String(err)}`);
            return { packageName, success: false };
          }
        }))
      )
    );

    const failedPackages: string[] = [];
    for (const r of results) {
      if (!r) continue;
      if (r.success) {
        consola.success(
          `Restored ${r.packageName} (${(r as { copied: number }).copied} files)`
        );
        restored++;
      } else {
        failed++;
        failedPackages.push(r.packageName);
      }
    }

    consola.info(
      `Restore complete: ${restored} restored, ${failed} failed in ${timer.elapsed()}`
    );
    output({ restored, failed, failedPackages, elapsed: timer.elapsedMs() } satisfies RestoreOutput);
    if (failed > 0) process.exitCode = 1;

    if (isDryRun()) printDryRunReport();
  },
});
