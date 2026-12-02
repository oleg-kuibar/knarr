import { defineCommand } from "citty";
import { resolve, basename } from "node:path";
import { consola } from "../utils/console.js";
import {
  assertNotAFile,
  copyBackupIntoPlace,
  discardBackup,
  findTargetSharers,
  findUnrecordedCopy,
  handBackupToSharers,
  mustKeepLinkTarget,
  linkedTargetIsKnarrCopy,
  listInterruptedLinks,
  removeInjected,
} from "../core/injector.js";
import type { TargetSharer } from "../core/injector.js";
import { removeLink, readConsumerState, unreliableStateMessage, withLinkLock } from "../core/tracker.js";
import { unregisterConsumer, warnOnRefusedRegistryWrite } from "../core/tracker.js";
import { getNodeModulesPackagePath } from "../utils/paths.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { detectBundler } from "../utils/bundler-detect.js";
import type { BundlerInfo } from "../utils/bundler-detect.js";
import { removeFromTranspilePackages } from "../utils/nextjs-config.js";
import { Timer } from "../utils/timer.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { errorWithSuggestion } from "../utils/errors.js";
import { UserError } from "../utils/user-error.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import type { LinkEntry, PackageManager } from "../types.js";

export interface RemoveOutput {
  removedPackages: string[];
  failedPackages: string[];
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

    const read = await readConsumerState(consumerPath);
    if (!read.reliable) {
      errorWithSuggestion(unreliableStateMessage(consumerPath, read.reason));
      output({ removedPackages: [], failedPackages: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
      process.exitCode = 1;
      return;
    }

    if (args.all) {
      const names = [
        ...Object.keys(read.state.links),
        ...(await listInterruptedLinks(consumerPath, read.state)),
      ];

      if (names.length === 0) {
        consola.info("No linked packages to remove");
        output({ removedPackages: [], failedPackages: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
        return;
      }

      if (!args.yes) {
        const confirmed = await consola.prompt(
          `Remove ${names.length} linked package(s)? (${names.join(", ")})`,
          { type: "confirm" }
        );
        if (!confirmed || typeof confirmed === "symbol") {
          consola.info("Cancelled");
          output({ removedPackages: [], failedPackages: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
          return;
        }
      }

      const removedPackages: string[] = [];
      const failedPackages: string[] = [];
      for (const packageName of names) {
        try {
          if (await removeSinglePackage(consumerPath, packageName)) removedPackages.push(packageName);
        } catch (err) {
          failedPackages.push(packageName);
          consola.warn(
            `Failed to remove ${packageName}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      consola.success(`Removed ${removedPackages.length} Knarr link(s)${failedPackages.length > 0 ? `, ${failedPackages.length} failed` : ""} in ${timer.elapsed()}`);
      output({ removedPackages, failedPackages, elapsed: timer.elapsedMs() } satisfies RemoveOutput);
      if (failedPackages.length > 0) process.exitCode = 1;
      if (isDryRun()) printDryRunReport();
      return;
    }

    const packageName = args.package;
    if (!packageName) {
      throw new UserError("Package name required. Use --all to remove all linked packages.");
    }

    try {
      if (!(await removeSinglePackage(consumerPath, packageName))) {
        consola.info(`Package "${packageName}" is not linked in this project, nothing to remove`);
        output({ removedPackages: [], failedPackages: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
        return;
      }
    } catch (err) {
      errorWithSuggestion(
        `Failed to remove ${packageName}: ${err instanceof Error ? err.message : String(err)}`
      );
      output({ removedPackages: [], failedPackages: [packageName], elapsed: timer.elapsedMs() } satisfies RemoveOutput);
      process.exitCode = 1;
      return;
    }

    consola.success(`Removed Knarr link for ${packageName} in ${timer.elapsed()}`);
    output({ removedPackages: [packageName], failedPackages: [], elapsed: timer.elapsedMs() } satisfies RemoveOutput);

    if (isDryRun()) printDryRunReport();
  },
});

/** Returns false when there was nothing to remove. */
export async function removeSinglePackage(consumerPath: string, packageName: string): Promise<boolean> {
  return withLinkLock(consumerPath, packageName, async (read) => {
    if (!read.reliable) throw new Error(unreliableStateMessage(consumerPath, read.reason));
    const link = read.state.links[packageName];
    if (link) {
      await removeLinkedPackage(consumerPath, packageName, link);
      return true;
    }
    return removeUnrecordedCopy(consumerPath, packageName);
  });
}

async function removeUnrecordedCopy(consumerPath: string, packageName: string): Promise<boolean> {
  const { packageManager, nodeModulesCompatible } = (await inspectProjectPackageManager(consumerPath)).resolve();
  if (!nodeModulesCompatible) return false;
  const leftover = await findUnrecordedCopy(consumerPath, packageName);
  if (leftover === null) return false;
  const { kind, sharers } = leftover;
  if (kind !== "restorable" && sharers.length > 0) return false;
  if (kind === "linked") {
    warnCopyLeftInPlace(packageName, packageManager);
    return false;
  }
  if (kind === "restorable" && sharers.length > 0) {
    await handBackupToSharers(consumerPath, packageName, sharers);
    await discardBackup(consumerPath, packageName);
    warnStillShared(packageName, sharers);
  } else if (kind === "restorable") {
    const restored = await copyBackupIntoPlace(consumerPath, packageName, packageManager);
    await discardBackup(consumerPath, packageName);
    if (!restored) {
      warnCopyLeftInPlace(packageName, packageManager);
      return false;
    }
    consola.success(`Restored original ${packageName} after an interrupted link`);
  } else {
    await removeInjected(consumerPath, packageName, packageManager);
  }
  const { bundler, nextConfig, tailwindCss } = await findEditedConfigs(consumerPath);
  if (nextConfig || tailwindCss) {
    consola.info(
      `The interrupted link recorded no config edits, so any transpilePackages or @source entry for ${packageName} was left in place. Remove it by hand if Knarr added it.`
    );
  }
  await unregisterConsumer(packageName, consumerPath).catch(warnOnRefusedRegistryWrite);
  await removeUnusedVitePlugin(consumerPath, bundler);
  return true;
}

function warnCopyLeftInPlace(packageName: string, packageManager: PackageManager): void {
  consola.warn(
    `node_modules/${packageName} is a link to a copy Knarr injected, but this project has no record or backup of it. Another project may use that copy, so Knarr left it in place. To get the original back, delete the link's target and reinstall with ${packageManager}.`
  );
}

function warnStillShared(packageName: string, sharers: TargetSharer[]): void {
  consola.warn(
    `${packageName} is still linked in ${sharers.map((sharer) => sharer.consumerPath).join(", ")}, which uses the same installed copy, so Knarr left that copy in place. The original returns when it is removed there too.`
  );
}

async function findEditedConfigs(
  consumerPath: string
): Promise<{ bundler: BundlerInfo; nextConfig: string | null; tailwindCss: string | null }> {
  const bundler = await detectBundler(consumerPath);
  const { findTailwindCss } = await import("../utils/tailwind-source.js");
  return {
    bundler,
    nextConfig: bundler.type === "next" ? bundler.configFile : null,
    tailwindCss: await findTailwindCss(consumerPath),
  };
}

async function removeLinkedPackage(consumerPath: string, packageName: string, link: LinkEntry): Promise<void> {
  verbose(`[remove] Removing ${packageName}`);

  const reinstalled = !(await linkedTargetIsKnarrCopy(consumerPath, packageName, link));
  if (reinstalled && link.backupExists) await assertNotAFile(getNodeModulesPackagePath(consumerPath, packageName));

  const sharers = reinstalled ? [] : await findTargetSharers(consumerPath, packageName);
  const keepsShared = sharers.length > 0;

  let restored = false;
  if (keepsShared) {
    await handBackupToSharers(consumerPath, packageName, sharers);
    warnStillShared(packageName, sharers);
  } else if (reinstalled) {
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

  if (!restored && !reinstalled && !keepsShared) {
    if (await mustKeepLinkTarget(consumerPath, packageName, link.packageManager, link.version)) {
      warnCopyLeftInPlace(packageName, link.packageManager);
    } else {
      await removeInjected(consumerPath, packageName, link.packageManager, link.version);
    }
  }

  const edits = link.configEdits;
  const { bundler, nextConfig, tailwindCss } = await findEditedConfigs(consumerPath);

  if (edits?.includes("transpilePackages") && nextConfig) {
    const result = await removeFromTranspilePackages(nextConfig, packageName);
    if (result.modified) {
      verbose(`[remove] Removed ${packageName} from ${basename(nextConfig)}`);
    }
  }

  if (edits?.includes("tailwindSource") && tailwindCss) {
    const { removeTailwindSource } = await import("../utils/tailwind-source.js");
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

  await removeLink(consumerPath, packageName);
  if (link.backupExists || reinstalled || keepsShared) await discardBackup(consumerPath, packageName);
  await unregisterConsumer(packageName, consumerPath).catch(warnOnRefusedRegistryWrite);

  await removeUnusedVitePlugin(consumerPath, bundler);
}

async function removeUnusedVitePlugin(consumerPath: string, bundler: BundlerInfo): Promise<void> {
  if (bundler.type === "vite" && bundler.configFile) {
    const read = await readConsumerState(consumerPath);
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
