import { join } from "node:path";
import { consola } from "./console.js";
import { objectField, readJsonObject, stringField } from "./json.js";
import { isDryRun } from "./logger.js";
import type { ResolvedPackageManager } from "./package-manager.js";
import { KNARR_VERSION } from "./version.js";

export const KNARR_DEV_DEPENDENCY = `knarr@${KNARR_VERSION}`;

export async function hasPinnedKnarr(consumerPath: string): Promise<boolean> {
  try {
    const manifest = await readJsonObject(join(consumerPath, "package.json"));
    const declared = ["devDependencies", "dependencies"].some(
      (field) => objectField(manifest, field)?.["knarr"] !== undefined
    );
    if (!declared) return false;
    const installed = await readJsonObject(join(consumerPath, "node_modules", "knarr", "package.json"));
    return stringField(installed, "version") === KNARR_VERSION;
  } catch {
    return false;
  }
}

export async function installKnarrDevDependency(
  consumerPath: string,
  packageManager: ResolvedPackageManager
): Promise<boolean> {
  if (await hasPinnedKnarr(consumerPath)) {
    consola.info(`${KNARR_DEV_DEPENDENCY} is already installed`);
    return true;
  }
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
  return ok;
}
