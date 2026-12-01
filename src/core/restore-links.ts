import { consola } from "../utils/console.js";
import pLimit from "../utils/concurrency.js";
import { verbose } from "../utils/logger.js";
import type { ProjectPackageManager } from "../utils/package-manager.js";
import type { LinkEntry } from "../types.js";
import { getStoreEntry } from "./store.js";
import { inject, refreshBackupFromInstall } from "./injector.js";
import { addLink } from "./tracker.js";

const restoreLimit = pLimit(4);

export type RestoredLink =
  | { packageName: string; success: true; copied: number }
  | { packageName: string; success: false };

export function restoreLinks(
  consumerPath: string,
  projectPackageManager: ProjectPackageManager,
  links: [string, LinkEntry][]
): Promise<RestoredLink[]> {
  return Promise.all(
    links.map(([packageName, link]) =>
      restoreLimit(async (): Promise<RestoredLink> => {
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
      })
    )
  );
}
