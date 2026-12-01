import { defineCommand } from "citty";
import { resolve, basename } from "node:path";
import { consola } from "../utils/console.js";
import { copyBackupIntoPlace, discardBackup, linkedTargetIsKnarrCopy, removeInjected } from "../core/injector.js";
import { removeLink, readConsumerStateSafe, unreliableStateMessage } from "../core/tracker.js";
import { unregisterConsumer, warnOnRefusedRegistryWrite } from "../core/tracker.js";
import { detectBundler } from "../utils/bundler-detect.js";
import { removeFromTranspilePackages } from "../utils/nextjs-config.js";
import { Timer } from "../utils/timer.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { errorWithSuggestion } from "../utils/errors.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import type { ConfigEdit } from "../types.js";

export interface RemoveOutput {
  removed: string[];
  failed: string[];
  elapsed: number;
}

export default defineCommand({
  meta: {
    name: "remove",
    description: "Remove a Knarr-linked package and restore the original",
  },
  args: {
    package: {
      type: "positional",
      description: "Package name to remove",
      required: false,
    },
    all: {
      type: "boolean",
      description: "Remove all linked packages",
      default: false,
    },
    force: {
      type: "boolean",
      description: "Skip error checking",
      default: false,
    },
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
    const consumerPath = resolve(".");

    const read = await readConsumerStateSafe(consumerPath);
    if (!read.reliable) {
      errorWithSuggestion(unreliableStateMessage(consumerPath, read.reason));
      output({ removed: [], failed: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
      process.exitCode = 1;
      return;
    }

    if (args.all) {
      const links = Object.entries(read.state.links);

      if (links.length === 0) {
        consola.info("No linked packages to remove");
        output({ removed: [], failed: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
        return;
      }

      if (!args.yes) {
        const names = links.map(([name]) => name).join(", ");
        const confirmed = await consola.prompt(
          `Remove ${links.length} linked package(s)? (${names})`,
          { type: "confirm" }
        );
        if (!confirmed || typeof confirmed === "symbol") {
          consola.info("Cancelled");
          output({ removed: [], failed: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
          return;
        }
      }

      const removed: string[] = [];
      const failed: string[] = [];
      for (const [packageName, link] of links) {
        try {
          await removeSinglePackage(consumerPath, packageName, link);
          removed.push(packageName);
        } catch (err) {
          failed.push(packageName);
          consola.warn(
            `Failed to remove ${packageName}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      consola.success(`Removed ${removed.length} Knarr link(s)${failed.length > 0 ? `, ${failed.length} failed` : ""} in ${timer.elapsed()}`);
      output({ removed, failed, elapsed: timer.elapsedMs() } satisfies RemoveOutput);
      if (failed.length > 0) process.exitCode = 1;
      if (isDryRun()) printDryRunReport();
      return;
    }

    // Single package removal
    const packageName = args.package;
    if (!packageName) {
      errorWithSuggestion("Package name required. Use --all to remove all linked packages.");
      process.exit(1);
    }

    const link = read.state.links[packageName];
    if (!link) {
      if (args.force) {
        consola.warn(`Package "${packageName}" is not linked, skipping`);
        output({ removed: [], failed: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
        return;
      }
      errorWithSuggestion(`Package "${packageName}" is not linked in this project`);
      process.exit(1);
    }

    try {
      await removeSinglePackage(consumerPath, packageName, link);
    } catch (err) {
      errorWithSuggestion(
        `Failed to remove ${packageName}: ${err instanceof Error ? err.message : String(err)}`
      );
      output({ removed: [], failed: [packageName], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
      process.exitCode = 1;
      return;
    }

    consola.success(`Removed Knarr link for ${packageName} in ${timer.elapsed()}`);
    output({ removed: [packageName], failed: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);

    if (isDryRun()) printDryRunReport();
  },
});

export async function removeSinglePackage(
  consumerPath: string,
  packageName: string,
  link: {
    backupExists: boolean;
    packageManager: "npm" | "pnpm" | "yarn" | "bun";
    version?: string;
    marked?: boolean;
    configEdits?: ConfigEdit[];
  }
): Promise<void> {
  verbose(`[remove] Removing ${packageName}`);

  const reinstalled = !(await linkedTargetIsKnarrCopy(consumerPath, packageName, link));

  let restored = false;
  if (reinstalled) {
    consola.info(
      `${packageName} was reinstalled since it was linked, so Knarr kept the installed copy and dropped its older backup.`
    );
  } else if (link.backupExists) {
    try {
      restored = await copyBackupIntoPlace(
        consumerPath,
        packageName,
        link.packageManager,
        link.version
      );
    } catch (err) {
      throw new Error(
        `Failed to restore the backup of ${packageName}: ${err instanceof Error ? err.message : String(err)}. ` +
        `The link and its backup are kept, so run \`knarr remove ${packageName}\` again once the cause is fixed.`,
        { cause: err }
      );
    }
    if (restored) {
      consola.success(`Restored original ${packageName} from backup`);
    }
  }

  // Remove from node_modules when there is no original package to restore.
  if (!restored && !reinstalled) {
    await removeInjected(consumerPath, packageName, link.packageManager, link.version);
  }

  const edits = link.configEdits;
  const bundler = await detectBundler(consumerPath);
  const nextConfig = bundler.type === "next" ? bundler.configFile : undefined;
  const { findTailwindCss, removeTailwindSource } = await import("../utils/tailwind-source.js");
  const tailwindCss =
    edits === undefined || edits.includes("tailwindSource")
      ? await findTailwindCss(consumerPath)
      : null;

  if (edits?.includes("transpilePackages") && nextConfig) {
    const result = await removeFromTranspilePackages(nextConfig, packageName);
    if (result.modified) {
      verbose(`[remove] Removed ${packageName} from ${basename(nextConfig)}`);
    }
  }

  if (edits?.includes("tailwindSource") && tailwindCss) {
    const twResult = await removeTailwindSource(tailwindCss, packageName);
    if (twResult.modified) {
      verbose(`[remove] Removed @source for ${packageName} from ${basename(tailwindCss)}`);
    }
  }

  if (edits === undefined && (nextConfig || tailwindCss)) {
    consola.info(
      `This link predates Knarr recording its config edits, so any transpilePackages or @source entry for ${packageName} was left in place. Remove it by hand if Knarr added it.`
    );
  }

  // Update state (removeLink deletes entry before we check remaining links)
  await removeLink(consumerPath, packageName);
  if (restored || reinstalled) await discardBackup(consumerPath, packageName);
  await unregisterConsumer(packageName, consumerPath).catch(warnOnRefusedRegistryWrite);

  // Remove Vite plugin if this was the last linked package
  if (bundler.type === "vite" && bundler.configFile) {
    const read = await readConsumerStateSafe(consumerPath);
    if (read.reliable && Object.keys(read.state.links).length === 0) {
      const { removeFromViteConfig } = await import("../utils/vite-config.js");
      const result = await removeFromViteConfig(bundler.configFile);
      if (result.modified) {
        verbose(`[remove] Removed Knarr plugin from ${basename(bundler.configFile)}`);
      } else if (result.error) {
        consola.info(
          `Could not edit ${basename(bundler.configFile)} (${result.error}). Remove the knarr/vite import and knarr() by hand.`
        );
      }
    }
  }
}
