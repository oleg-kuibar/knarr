import { consola } from "../utils/console.js";
import pLimit from "../utils/concurrency.js";
import { verbose } from "../utils/logger.js";
import type { ProjectPackageManager } from "../utils/package-manager.js";
import { getStoreEntry } from "./store.js";
import { inject, refreshBackupFromInstall } from "./injector.js";
import { addLink, registerConsumer, unreliableStateMessage, warnOnRefusedRegistryWrite, withLinkLock } from "./tracker.js";

const restoreLimit = pLimit(4);

export type RestoredLink =
  | { packageName: string; success: true; copied: number }
  | { packageName: string; success: false };

export async function restoreLinks(
  consumerPath: string,
  projectPackageManager: ProjectPackageManager,
  packageNames: string[]
): Promise<RestoredLink[]> {
  const results = await Promise.all(
    packageNames.map((packageName) =>
      restoreLimit(() => withLinkLock(consumerPath, packageName, async (locked): Promise<RestoredLink | null> => {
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
          await registerConsumer(packageName, consumerPath).catch(warnOnRefusedRegistryWrite);
          const packageManager = projectPackageManager.resolve(
            link.packageManager
          ).packageManager;
          const backedUp = await refreshBackupFromInstall(consumerPath, entry, packageManager, link);
          const result = await inject(entry, consumerPath, packageManager);
          await addLink(consumerPath, packageName, {
            ...link,
            backupExists: link.backupExists || backedUp,
            contentHash: result.entry.meta.contentHash,
            buildId: result.entry.meta.buildId ?? "",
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
  return results.filter((result) => result !== null);
}
