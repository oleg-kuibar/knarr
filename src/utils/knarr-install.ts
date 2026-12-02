import { consola } from "./console.js";
import { isDryRun } from "./logger.js";
import type { ResolvedPackageManager } from "./package-manager.js";
import { KNARR_VERSION } from "./version.js";

export const KNARR_DEV_DEPENDENCY = `knarr@${KNARR_VERSION}`;

export async function installKnarrDevDependency(packageManager: ResolvedPackageManager): Promise<void> {
  const installCmd = packageManager.installCommand([KNARR_DEV_DEPENDENCY], { dev: true });
  consola.info(
    isDryRun()
      ? `[dry-run] Would install ${KNARR_DEV_DEPENDENCY} as devDependency`
      : `Installing ${KNARR_DEV_DEPENDENCY} as devDependency...`
  );
  const ok = await packageManager.run(installCmd);
  if (ok && !isDryRun()) {
    consola.success(`Installed ${KNARR_DEV_DEPENDENCY}`);
  } else if (!ok) {
    consola.warn(`Install failed. Run manually: ${packageManager.formatCommand(installCmd)}`);
  }
}
