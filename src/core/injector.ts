import { lstat, readFile, readdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { platform } from "node:os";
import { consola } from "../utils/console.js";
import type { ConsumerState, PackageJson, PackageManager, StoreEntry } from "../types.js";
import {
  decodePackageName,
  getConsumerBackupPath,
  getConsumerKnarrDir,
  getNodeModulesPackagePath,
  getStorePackagePath,
} from "../utils/paths.js";
import { UserError } from "../utils/user-error.js";
import { isValidPackageIdentity } from "../utils/validators.js";
import {
  INJECTED_MARKER,
  atomicWriteFile,
  diffTrees,
  incrementalCopy,
  removeDir,
  ensureDir,
  exists,
  copyDir,
  isNodeError,
  moveDir,
  assertInsideProject,
  isPathInside,
  resolvesInside,
} from "../utils/fs.js";
import type { TreeDiff } from "../utils/fs.js";
import { withStoreEntryLock } from "./history.js";
import { activatedAt, getStoreEntry } from "./store.js";
import { getConsumers, readConsumersRegistrySafe, readConsumerState, updateConsumerState } from "./tracker.js";
import { createBinLinks, removeBinLinks } from "../utils/bin-linker.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { recordMutation } from "../utils/dry-run.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { pnpmModulesManifestField } from "../utils/pm-detect.js";
import { findInstallRoot } from "../utils/workspace.js";
import { invalidateBundlerCache } from "../utils/bundler-cache.js";
import { asPackageJson, objectField, parseJsonObject, stringRecordField } from "../utils/json.js";
import type { JsonObject } from "../utils/json.js";

export interface InjectResult {
  /** The build that was copied. Newer than the one passed in when a publish replaced that one meanwhile. */
  entry: StoreEntry;
  copied: number;
  removed: number;
  skipped: number;
  binLinkCount: number;
  cacheInvalidationCount: number;
}

export interface InjectOptions {
  /** Force copy all files, bypassing hash comparison */
  force?: boolean;
}

/**
 * Inject a package from the store into a consumer's node_modules.
 * Strategy depends on the package manager:
 * - npm/yarn/bun: direct node_modules/<pkg>/ (Bun isolated symlinks must stay local)
 * - pnpm: follow .pnpm/ structure
 * - yarn with nodeLinker: pnpm: follow .store/ structure
 */
export async function inject(
  storeEntry: StoreEntry,
  consumerPath: string,
  pm: PackageManager,
  options: InjectOptions = {}
): Promise<InjectResult> {
  await assertPackageParentInNodeModules(consumerPath, storeEntry.name);
  const targetDir = await resolveInjectionTarget(
    consumerPath,
    storeEntry.name,
    pm,
    storeEntry.version,
    { repairMissingLink: true }
  );

  verbose(`[inject] ${storeEntry.name}@${storeEntry.version} → ${targetDir}`);

  const detached = await detachOutsideLink(consumerPath, targetDir, storeEntry.name);
  await ensureDir(targetDir);
  const previousPkg = detached ? null : await readPackageJson(targetDir);
  await ensureInjectedMarker(targetDir, storeEntry.name);
  const { entry, copied, removed, skipped } = await copyOneBuild(storeEntry, targetDir, {
    force: options.force,
    emptyDest: detached,
  });

  verbose(`[inject] ${copied} copied, ${removed} removed, ${skipped} skipped`);

  const mayHaveChanged =
    copied > 0 || removed > 0 || (await findTargetSharers(consumerPath, storeEntry.name)).length > 0;
  const cacheInvalidationCount = mayHaveChanged
    ? await invalidateBundlerCache(consumerPath, storeEntry.name)
    : 0;

  // Read the published package.json for bin links
  const pkg = await readPackageJson(storeEntry.packageDir);
  if (previousPkg) {
    await removeBinLinks(consumerPath, previousPkg);
  }
  const binLinkCount = pkg ? await createBinLinks(consumerPath, storeEntry.name, pkg) : 0;

  if (binLinkCount > 0) {
    verbose(`[inject] Created ${binLinkCount} bin link(s)`);
  }

  return { entry, copied, removed, skipped, binLinkCount, cacheInvalidationCount };
}

type CopyOptions = NonNullable<Parameters<typeof incrementalCopy>[2]>;

const MAX_COPY_ATTEMPTS = 10;

/** Copy a store entry, starting over when another process replaces its build during the copy. */
async function copyOneBuild(
  storeEntry: StoreEntry,
  targetDir: string,
  options: CopyOptions
): Promise<{ entry: StoreEntry; copied: number; removed: number; skipped: number }> {
  const { name, version, packageDir } = storeEntry;
  if (isDryRun() || resolve(packageDir) !== resolve(getStorePackagePath(name, version))) {
    return { entry: storeEntry, ...(await incrementalCopy(packageDir, targetDir, options)) };
  }

  let build = await settledStoreEntry(storeEntry);
  const total = { copied: 0, removed: 0 };
  for (let attempt = 1; attempt <= MAX_COPY_ATTEMPTS; attempt++) {
    const copy = await incrementalCopy(packageDir, targetDir, attempt === 1 ? options : { force: options.force }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error })
    );
    const current = await settledStoreEntry(storeEntry);
    const replaced = !isSameBuild(build, current);
    if ("result" in copy) {
      total.copied += copy.result.copied;
      total.removed += copy.result.removed;
      if (!replaced) return { entry: current, ...total, skipped: copy.result.skipped };
    } else if (!replaced) {
      throw copy.error;
    }
    verbose(`[inject] ${name}@${version} was replaced while it was copied, copying it again`);
    build = current;
  }
  throw new Error(`${name}@${version} kept changing in the store while it was copied. Run the command again.`);
}

async function settledStoreEntry({ name, version }: StoreEntry): Promise<StoreEntry> {
  const entry =
    (await getStoreEntry(name, version)) ??
    (await withStoreEntryLock(name, version, () => getStoreEntry(name, version)));
  if (!entry) throw new Error(`${name}@${version} is no longer in the store. Publish it again.`);
  return entry;
}

function isSameBuild(a: StoreEntry, b: StoreEntry): boolean {
  return a.meta.contentHash === b.meta.contentHash && activatedAt(a.meta) === activatedAt(b.meta);
}

async function assertPackageParentInNodeModules(consumerPath: string, packageName: string): Promise<void> {
  const parent = dirname(getNodeModulesPackagePath(consumerPath, packageName));
  if (await resolvesInside(join(consumerPath, "node_modules"), parent)) return;
  throw new Error(
    `Refusing to change ${packageName}: ${parent} is a linked parent directory that resolves to ${await realpath(parent)}, outside node_modules. ` +
    "Knarr would overwrite or delete the files there. Replace that link with a real directory and run the command again."
  );
}

async function resolveBackupDir(consumerPath: string, packageName: string): Promise<string> {
  const backupDir = getConsumerBackupPath(consumerPath, packageName);
  await assertInsideProject(consumerPath, dirname(backupDir));
  return backupDir;
}

async function detachOutsideLink(
  consumerPath: string,
  targetDir: string,
  packageName: string
): Promise<boolean> {
  const kind = await entryKind(targetDir);
  if (kind !== "link" || !(await leadsOutsideNodeModules(consumerPath, packageName, targetDir))) return false;
  const linkedTo = await realpath(targetDir).catch(() => readlink(targetDir));
  consola.warn(
    isDryRun()
      ? `node_modules/${packageName} is a link to ${linkedTo}. Knarr would replace the link with an injected copy and leave ${linkedTo} untouched.`
      : `node_modules/${packageName} was a link to ${linkedTo}. Knarr replaced the link with an injected copy and left ${linkedTo} untouched.`
  );
  await removeDir(targetDir);
  return true;
}

async function leadsOutsideNodeModules(consumerPath: string, packageName: string, targetDir: string): Promise<boolean> {
  if (resolve(targetDir) !== resolve(getNodeModulesPackagePath(consumerPath, packageName))) return false;
  return !(await exists(targetDir)) || !(await resolvesInside(join(consumerPath, "node_modules"), targetDir));
}

async function directoryBehindLink(consumerPath: string, packageName: string, targetDir: string): Promise<string | null> {
  if ((await entryKind(targetDir)) !== "link") return null;
  return (await leadsOutsideNodeModules(consumerPath, packageName, targetDir)) ? null : realpath(targetDir);
}

async function ensureInjectedMarker(targetDir: string, packageName: string): Promise<void> {
  const markerPath = join(targetDir, INJECTED_MARKER);
  if (await exists(markerPath)) return;
  await atomicWriteFile(
    markerPath,
    `Knarr injected this directory from a local build of ${packageName}.\n` +
    `Run \`knarr remove ${packageName}\` to put your package manager's copy back.\n`
  );
}

async function entryKind(path: string): Promise<"directory" | "link" | "other" | null> {
  try {
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) return "link";
    return stats.isDirectory() ? "directory" : "other";
  } catch (err) {
    if (isNodeError(err) && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

async function isInjectedCopy(targetDir: string): Promise<boolean> {
  return exists(join(targetDir, INJECTED_MARKER));
}

async function holdsFilesBesideMarker(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name === INJECTED_MARKER || entry.name.startsWith(`${INJECTED_MARKER}.tmp-`)) continue;
    if (!entry.isDirectory() || (await holdsFilesBesideMarker(join(dir, entry.name)))) return true;
  }
  return false;
}

async function holdsOwnPackage(consumerPath: string, packageName: string, targetDir: string): Promise<boolean> {
  if ((await entryKind(targetDir)) === "other") return true;
  if (!(await exists(targetDir)) || (await isInjectedCopy(targetDir))) return false;
  return (
    (await leadsOutsideNodeModules(consumerPath, packageName, targetDir)) ||
    (await holdsFilesBesideMarker(targetDir))
  );
}

export async function assertNotAFile(targetDir: string): Promise<void> {
  if ((await entryKind(targetDir)) !== "other") return;
  throw new UserError(`Cannot create the directory ${targetDir}: ${targetDir} is a file.`, [
    `Delete or rename ${targetDir}, then run the command again.`,
  ]);
}

async function removeAllButMarker(targetDir: string): Promise<void> {
  for (const entry of await readdir(targetDir)) {
    if (entry !== INJECTED_MARKER) await removeDir(join(targetDir, entry));
  }
}

function predatesMarker(link: { marked?: boolean }): boolean {
  return link.marked !== true;
}

/**
 * Whether the package installed for a link is still the copy Knarr injected.
 * `false` means the package manager reinstalled it since the link was made, so that
 * directory holds the user's own package and callers must neither overwrite it nor
 * trust the backup taken before it.
 *
 * The answer is the `.knarr-injected` marker `inject()` writes, so a reinstall reads as
 * fresh even when the registry ships the same bytes Knarr published. A link entry with
 * `marked` unset was made by a Knarr that wrote no marker, so its installed copy counts
 * as Knarr's until the next inject records one. A directory without files, or none at all,
 * is nobody's install, so it also counts as Knarr's and the backup is restored rather than
 * dropped after `node_modules` was wiped.
 * `copyBackupIntoPlace` writes the marker before it deletes anything and removes it once
 * the restored copy is complete, so a restore that stopped partway is retried instead of kept.
 */
export async function linkedTargetIsKnarrCopy(
  consumerPath: string,
  packageName: string,
  link: { packageManager: PackageManager; version?: string; marked?: boolean }
): Promise<boolean> {
  if (predatesMarker(link)) return true;
  const installedDir = await resolveInjectionTarget(
    consumerPath,
    packageName,
    link.packageManager,
    link.version,
    { warnOnFallback: false }
  );
  return !(await holdsOwnPackage(consumerPath, packageName, installedDir));
}

const DRIFT_PATHS_SHOWN = 3;

export type CopyDrift =
  | { kind: "differs"; detail: string }
  | { kind: "unreadable"; reason: string };

/**
 * What differs between a linked package's installed copy and the store entry it was
 * injected from, or `null` when the copy matches. `differs` names the first few paths per
 * kind; it uses the comparison `inject()` runs, so `knarr restore` repairs exactly what it
 * reports. `unreadable` carries the error that stopped the comparison. Either result is
 * dropped as `null` when the store entry was republished while the comparison ran.
 */
export async function describeCopyDrift(entry: StoreEntry, installedDir: string): Promise<CopyDrift | null> {
  let drift: CopyDrift | null;
  try {
    const detail = summarizeTreeDiff(await diffTrees(entry.packageDir, installedDir));
    drift = detail === null ? null : { kind: "differs", detail };
  } catch (err) {
    drift = { kind: "unreadable", reason: err instanceof Error ? err.message : String(err) };
  }
  const current = await getStoreEntry(entry.name, entry.version);
  return current?.meta.contentHash === entry.meta.contentHash ? drift : null;
}

function summarizeTreeDiff({ missing, modified, extra }: TreeDiff): string | null {
  const parts = [
    { label: "missing", paths: missing },
    { label: "modified", paths: modified },
    { label: "unexpected", paths: extra },
  ]
    .filter(({ paths }) => paths.length > 0)
    .map(({ label, paths }) => {
      const shown = [...paths].sort().slice(0, DRIFT_PATHS_SHOWN).map((p) => p.replaceAll("\\", "/"));
      const more = paths.length > shown.length ? `, +${paths.length - shown.length} more` : "";
      return `${paths.length} ${label} (${shown.join(", ")}${more})`;
    });
  return parts.length === 0 ? null : parts.join(", ");
}

/**
 * Back up the installed version of a package before overwriting it, for a package that
 * is not linked yet.
 *
 * A directory carrying the `.knarr-injected` marker is Knarr's own, so it is never backed
 * up and an existing backup is kept. That keeps the original through a retried link whose
 * first attempt copied only part of the package. A directory without files is what
 * an interrupted run left behind, so an existing backup is kept too. Anything else is the
 * user's own package, and it replaces any existing backup, so an orphan backup from an
 * abandoned link never outranks what is installed now. With no `node_modules` entry at
 * all, a leftover backup is dropped rather than carried into the new link, because
 * restoring it would put back a package the package manager never installed. A backup of
 * a link is the exception: `inject` removes the link before it writes the copy.
 *
 * Pass the `version` you will inject. It lets Knarr find a declared package whose
 * `node_modules` link is missing in the pnpm or Yarn virtual store, as `inject` does.
 *
 * A backup left aside by a replacement that was interrupted partway is moved back into
 * place first, so a failed call never costs you the backup.
 */
export async function backupExisting(
  consumerPath: string,
  packageName: string,
  pm: PackageManager,
  version?: string
): Promise<boolean> {
  const backupDir = await resolveBackupDir(consumerPath, packageName);
  const installedDir = await resolveInjectionTarget(consumerPath, packageName, pm, version, {
    // inject() resolves the same target right after and owns the fallback warning.
    warnOnFallback: false,
  });
  await assertNotAFile(installedDir);
  const backup = await recoverInterruptedBackup(backupDir);
  if (await holdsOwnPackage(consumerPath, packageName, installedDir)) {
    await writeBackup((await directoryBehindLink(consumerPath, packageName, installedDir)) ?? installedDir, backupDir);
    return true;
  }
  const nothingInstalled =
    !(await exists(installedDir)) &&
    (await entryKind(getNodeModulesPackagePath(consumerPath, packageName))) === null;
  if (nothingInstalled && (backup === null || (await entryKind(backup)) !== "link")) {
    await removeDir(backupDir);
    return false;
  }
  for (const sharer of await findTargetSharers(consumerPath, packageName)) {
    const sharedBackup = await resolveBackupDir(sharer.consumerPath, packageName);
    if ((await entryKind(sharedBackup)) === null) continue;
    const replaced = await replacesLink(consumerPath, packageName, installedDir);
    await writeBackup(replaced ? installedDir : sharedBackup, backupDir);
    return true;
  }
  return backup !== null;
}

/** A consumer that links the same installed directory. `state` is null when it cannot be read. */
export interface TargetSharer {
  consumerPath: string;
  state: ConsumerState | null;
}

/**
 * The other registered consumers whose `node_modules/<package>` resolves to this consumer's
 * target, as members of one workspace do. One whose state cannot be read may still hold the link.
 */
export async function findTargetSharers(consumerPath: string, packageName: string): Promise<TargetSharer[]> {
  const target = await installedRealPath(consumerPath, packageName);
  if (target === null) return [];
  const project = await realpath(consumerPath);
  const sharers: TargetSharer[] = [];
  for (const other of await getConsumers(packageName)) {
    if ((await realpath(other).catch(() => null)) === project) continue;
    if ((await installedRealPath(other, packageName)) !== target) continue;
    const { state, reliable } = await readConsumerState(other);
    if (!reliable) {
      sharers.push({ consumerPath: other, state: null });
      continue;
    }
    const link = state.links[packageName];
    if (!link) continue;
    const targetDir = await resolveInjectionTarget(other, packageName, link.packageManager, link.version, {
      warnOnFallback: false,
    }).catch(() => null);
    if (targetDir === null || !(await replacesLink(other, packageName, targetDir))) {
      sharers.push({ consumerPath: other, state });
    }
  }
  return sharers;
}

async function replacesLink(consumerPath: string, packageName: string, targetDir: string): Promise<boolean> {
  return (
    (await entryKind(targetDir)) === "link" && (await leadsOutsideNodeModules(consumerPath, packageName, targetDir))
  );
}

async function installedRealPath(consumerPath: string, packageName: string): Promise<string | null> {
  return realpath(getNodeModulesPackagePath(consumerPath, packageName)).catch(() => null);
}

/**
 * Back up a package the user's package manager reinstalled over a Knarr link, so that
 * `remove` restores that install rather than an older one. A no-op while the installed
 * copy still carries the `.knarr-injected` marker or is empty, and for a link made by a
 * Knarr that wrote no marker, whose installed copy cannot be told apart from its own.
 */
export async function refreshBackupFromInstall(
  consumerPath: string,
  storeEntry: StoreEntry,
  pm: PackageManager,
  link: { marked?: boolean }
): Promise<boolean> {
  if (predatesMarker(link)) return false;
  const installedDir = await resolveInjectionTarget(consumerPath, storeEntry.name, pm, storeEntry.version, {
    warnOnFallback: false,
  });
  await assertNotAFile(installedDir);
  if (!(await holdsOwnPackage(consumerPath, storeEntry.name, installedDir))) return false;
  const backupSource = (await directoryBehindLink(consumerPath, storeEntry.name, installedDir)) ?? installedDir;
  await writeBackup(backupSource, await resolveBackupDir(consumerPath, storeEntry.name));
  verbose(`[restore] Backed up the freshly installed ${storeEntry.name}`);
  for (const sharer of await findTargetSharers(consumerPath, storeEntry.name)) {
    if (sharer.state) await giveBackup(sharer.consumerPath, storeEntry.name, await realpath(installedDir));
  }
  return true;
}

async function giveBackup(consumerPath: string, packageName: string, sourceDir: string): Promise<void> {
  await writeBackup(sourceDir, await resolveBackupDir(consumerPath, packageName));
  await updateConsumerState(consumerPath, (state) => {
    const link = state.links[packageName];
    if (link) link.backupExists = true;
  });
}

export async function handBackupToSharers(
  consumerPath: string,
  packageName: string,
  sharers: TargetSharer[]
): Promise<void> {
  const backup = await recoverInterruptedBackup(await resolveBackupDir(consumerPath, packageName));
  if (backup === null) return;
  for (const { consumerPath: sharer, state } of sharers) {
    if (state === null) {
      throw new Error(
        `${sharer} may use the same copy of ${packageName}, but its .knarr/state.json cannot be read. Knarr kept the backup of the original. Fix that file, then run the command again.`
      );
    }
    if ((await recoverInterruptedBackup(await resolveBackupDir(sharer, packageName))) === null) {
      await giveBackup(sharer, packageName, backup);
    }
  }
}

export async function discardBackup(consumerPath: string, packageName: string): Promise<void> {
  const backupDir = await resolveBackupDir(consumerPath, packageName);
  await removeDir(backupDir);
  await removeDir(interruptedBackupPath(backupDir));
}

const PREVIOUS_PREFIX = ".previous-";
const STAGING_PREFIX = ".staging-";

function interruptedBackupPath(backupDir: string): string {
  return join(dirname(backupDir), `${PREVIOUS_PREFIX}${basename(backupDir)}`);
}

async function recoverInterruptedBackup(backupDir: string): Promise<string | null> {
  const previousDir = interruptedBackupPath(backupDir);
  const hasBackup = (await entryKind(backupDir)) !== null;
  if ((await entryKind(previousDir)) === null) return hasBackup ? backupDir : null;
  if (hasBackup) {
    verbose(`[backup] Dropping ${previousDir}, superseded by the backup that replaced it`);
    await removeDir(previousDir);
    return backupDir;
  }
  verbose(`[backup] Restoring the backup left at ${previousDir} by an interrupted run`);
  await moveDir(previousDir, backupDir);
  return isDryRun() ? previousDir : backupDir;
}

async function writeBackup(installedDir: string, backupDir: string): Promise<void> {
  await recoverInterruptedBackup(backupDir);
  const stagingDir = join(dirname(backupDir), `${STAGING_PREFIX}${basename(backupDir)}`);
  const previousDir = interruptedBackupPath(backupDir);
  await removeDir(stagingDir);
  await ensureDir(dirname(backupDir));
  await copyDir(installedDir, stagingDir);

  const hadBackup = (await entryKind(backupDir)) !== null;
  if (hadBackup) await moveDir(backupDir, previousDir);
  try {
    await moveDir(stagingDir, backupDir);
  } catch (err) {
    await removeDir(stagingDir);
    throw new Error(
      hadBackup
        ? `Failed to replace the backup at ${backupDir}. The package it held is at ${previousDir}, and Knarr puts it back on the next run.`
        : `Failed to write the backup at ${backupDir}.`,
      { cause: err }
    );
  }
  await removeDir(previousDir);
}

export async function copyBackupIntoPlace(
  consumerPath: string,
  packageName: string,
  pm: PackageManager,
  version?: string
): Promise<boolean> {
  const backupDir = await recoverInterruptedBackup(await resolveBackupDir(consumerPath, packageName));
  if (backupDir === null) return false;

  await assertPackageParentInNodeModules(consumerPath, packageName);
  const installedDir = await resolveInjectionTarget(consumerPath, packageName, pm, version);
  const restoresDirectory = (await lstat(backupDir)).isDirectory();
  const behindLink = await directoryBehindLink(consumerPath, packageName, installedDir);
  const injectedBehindLink = behindLink !== null && (await isInjectedCopy(behindLink)) ? behindLink : null;
  if (behindLink !== null && !restoresDirectory) return false;
  const targetDir = injectedBehindLink ?? installedDir;
  const currentPkg = await readPackageJson(targetDir);
  if (currentPkg) {
    await removeBinLinks(consumerPath, currentPkg);
  }
  if ((await entryKind(targetDir)) === "directory") {
    await ensureInjectedMarker(targetDir, packageName);
    await removeAllButMarker(targetDir);
    if (!restoresDirectory) await removeDir(targetDir);
  } else {
    await removeDir(targetDir);
    if (restoresDirectory) {
      await ensureDir(targetDir);
      await ensureInjectedMarker(targetDir, packageName);
    }
  }
  await copyDir(backupDir, targetDir);
  const restoredPkg = await readPackageJson(isDryRun() ? backupDir : targetDir);
  if (restoredPkg) {
    const binLinkCount = await createBinLinks(consumerPath, packageName, restoredPkg);
    if (binLinkCount > 0) {
      verbose(`[restore] Restored ${binLinkCount} original bin link(s) for ${packageName}`);
    }
  }
  if (restoresDirectory) await removeDir(join(targetDir, INJECTED_MARKER));
  return true;
}

export interface UnrecordedCopy {
  kind: "restorable" | "removable" | "linked";
  sharers: TargetSharer[];
}

export async function findUnrecordedCopy(consumerPath: string, packageName: string): Promise<UnrecordedCopy | null> {
  const kind = await classifyUnrecordedCopy(consumerPath, packageName);
  if (kind === null) return null;
  const { problem } = await readConsumersRegistrySafe();
  if (problem) {
    throw new Error(
      `An interrupted link left Knarr's copy of ${packageName} in node_modules, and another project may use it, but consumers.json cannot be read. ${problem.hint}`
    );
  }
  return { kind, sharers: await findTargetSharers(consumerPath, packageName) };
}

export async function listInterruptedLinks(consumerPath: string, state: ConsumerState): Promise<string[]> {
  const entries = await readdir(join(getConsumerKnarrDir(consumerPath), "backups")).catch((): string[] => []);
  const names = entries
    .map((entry) => (entry.startsWith(PREVIOUS_PREFIX) ? entry.slice(PREVIOUS_PREFIX.length) : entry))
    .filter((entry) => !entry.startsWith(STAGING_PREFIX))
    .map(decodePackageName)
    .filter((name) => isValidPackageIdentity(name, "0.0.0") && state.links[name] === undefined);
  const interrupted: string[] = [];
  for (const name of new Set(names)) {
    if ((await classifyUnrecordedCopy(consumerPath, name)) === "restorable") interrupted.push(name);
  }
  return interrupted;
}

export async function keepsInstalledCopy(
  consumerPath: string,
  packageName: string,
  pm: PackageManager,
  version: string
): Promise<boolean> {
  const targetDir = await resolveInjectionTarget(consumerPath, packageName, pm, version, { warnOnFallback: false });
  if (await directoryBehindLink(consumerPath, packageName, targetDir)) return true;
  return (
    resolve(targetDir) !== resolve(getNodeModulesPackagePath(consumerPath, packageName)) &&
    (await isInjectedCopy(targetDir))
  );
}

async function classifyUnrecordedCopy(
  consumerPath: string,
  packageName: string
): Promise<UnrecordedCopy["kind"] | null> {
  const directPath = getNodeModulesPackagePath(consumerPath, packageName);
  const installed = await entryKind(directPath);
  const injected = await isInjectedCopy(directPath);
  const backupDir = await resolveBackupDir(consumerPath, packageName);
  const backup = (await entryKind(backupDir)) ?? (await entryKind(interruptedBackupPath(backupDir)));
  if (backup !== null) {
    const detachedLink = installed === null && backup === "link";
    const emptied = installed === "directory" && !(await holdsFilesBesideMarker(directPath));
    return injected || detachedLink || emptied ? "restorable" : null;
  }
  if (!injected) return null;
  return installed === "directory" ? "removable" : "linked";
}

/**
 * Remove an injected package from node_modules.
 */
export async function removeInjected(
  consumerPath: string,
  packageName: string,
  pm: PackageManager,
  version?: string
): Promise<void> {
  const directPath = getNodeModulesPackagePath(consumerPath, packageName);
  await assertPackageParentInNodeModules(consumerPath, packageName);
  const targetDir = await resolveInjectionTarget(consumerPath, packageName, pm, version);
  const pkg = await readPackageJson(targetDir);
  if (pkg) {
    await removeBinLinks(consumerPath, pkg);
  }
  if (!isDryRun() && (await entryKind(targetDir)) === "directory") await removeAllButMarker(targetDir);
  await removeDir(targetDir);
  if (resolve(targetDir) !== resolve(directPath)) {
    await removeDir(directPath);
  }
}

/**
 * Check for missing transitive dependencies.
 * Returns a list of dependency names that are in the linked package's
 * dependencies but not installed in the consumer's node_modules.
 */
export async function checkMissingDeps(
  storeEntry: StoreEntry,
  consumerPath: string,
  pm?: PackageManager
): Promise<string[]> {
  return (await findMissingDependencies(storeEntry, consumerPath, pm)).map((dep) => dep.name);
}

export async function findMissingDependencies(
  storeEntry: StoreEntry,
  consumerPath: string,
  pm?: PackageManager
): Promise<{ name: string; range: string }[]> {
  const pkg = await readPackageJson(storeEntry.packageDir);
  if (!pkg) return [];

  const manifest = { ...pkg };
  const ranges = new Map([
    ...Object.entries(stringRecordField(manifest, "dependencies")),
    ...Object.entries(stringRecordField(manifest, "peerDependencies")).filter(
      ([name]) => !pkg.peerDependenciesMeta?.[name]?.optional
    ),
  ]);

  const deps = [...ranges].filter(([name]) => !hasVersionSuffix(name));
  const results = await Promise.all(
    deps.map(async ([name, range]) => ({
      name,
      range,
      installed: await isDependencyInstalledForPackage(name, storeEntry, consumerPath, pm),
    }))
  );
  return results.filter((r) => !r.installed).map(({ name, range }) => ({ name, range }));
}

function hasVersionSuffix(name: string): boolean {
  return name.indexOf("@", 1) !== -1;
}

async function isDependencyInstalledForPackage(
  dependencyName: string,
  storeEntry: StoreEntry,
  consumerPath: string,
  pm?: PackageManager
): Promise<boolean> {
  if (await exists(join(consumerPath, "node_modules", dependencyName))) {
    return true;
  }

  if (!pm) return false;

  const targetDir = await resolveInjectionTarget(
    consumerPath,
    storeEntry.name,
    pm,
    storeEntry.version,
    { warnOnFallback: false }
  );
  return dependencyVisibleFromDirectory(targetDir, dependencyName);
}

async function dependencyVisibleFromDirectory(
  startDir: string,
  dependencyName: string
): Promise<boolean> {
  const realStart = await realpath(startDir).catch((err: unknown) => {
    if (isNodeError(err) && err.code === "ENOENT") return startDir;
    throw err;
  });

  let dir = realStart;
  for (;;) {
    if (await exists(join(dir, "node_modules", dependencyName))) {
      return true;
    }

    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Resolve the actual target directory in node_modules for a given
 * package manager strategy.
 */
export async function resolveInjectionTarget(
  consumerPath: string,
  packageName: string,
  pm: PackageManager,
  version?: string,
  options: { warnOnFallback?: boolean; repairMissingLink?: boolean } = {}
): Promise<string> {
  const directPath = getNodeModulesPackagePath(consumerPath, packageName);
  const projectPackageManager = await inspectProjectPackageManager(consumerPath);
  const resolvedPackageManager = projectPackageManager.resolve(pm);
  if (!resolvedPackageManager.nodeModulesCompatible) {
    throw new Error(resolvedPackageManager.incompatibilityReason);
  }

  const storeKind = resolvedPackageManager.layout === "pnpm" ||
    resolvedPackageManager.layout === "yarn-pnpm"
    ? resolvedPackageManager.layout
    : null;

  if (!storeKind) {
    if (resolvedPackageManager.layout === "bun") {
      return resolveBunTarget(consumerPath, directPath, packageName);
    }
    return directPath;
  }

  if ((await entryKind(directPath)) === "directory") return directPath;

  const listStoreDirs = (ownerDir: string): Promise<string[]> =>
    storeKind === "pnpm"
      ? getPnpmVirtualStoreDirs(ownerDir)
      : getYarnPnpmStoreDirs(ownerDir, resolvedPackageManager.virtualStoreFolder);
  const virtualStoreDirs = await listStoreDirs(consumerPath);

  // pnpm / Yarn pnpm-linker: follow the package symlink into its virtual store.
  try {
    const realPath = await resolvePackageEntrySymlink(directPath);
    if (realPath) {
      const linkableStoreDirs = [...virtualStoreDirs, ...(await listStoreDirs(await findInstallRoot(consumerPath)))];
      const valid = storeKind === "pnpm"
        ? await isPnpmVirtualStorePackageRealPath(linkableStoreDirs, packageName, realPath)
        : await isYarnPnpmStorePackageRealPath(linkableStoreDirs, realPath);
      if (!valid) {
        throw new Error(
          `Refusing to inject ${packageName}: node_modules entry resolves outside a configured ${storeKindLabel(storeKind)} virtual store (${realPath})`
        );
      }
      // The consumer's own node_modules/<pkg> link: check the name only. A different
      // version here is expected after the library bumps its version mid-development.
      // Scanned virtual-store candidates (no direct link) still require the version.
      await validateResolvedPackageIdentity(realPath, packageName, undefined, storeKind);
      verbose(`[inject] ${storeKindLabel(storeKind)}: resolved symlink → ${realPath}`);
      return realPath;
    }
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
      // Symlink doesn't exist yet, fall through
    } else {
      if (isNodeError(err)) {
        verbose(`${storeKindLabel(storeKind)} symlink resolution error: ${err instanceof Error ? err.message : String(err)}`);
      }
      throw err;
    }
  }

  // If no direct symlink exists, try to find this version in known virtual stores.
  const existingStoreDirs: string[] = [];
  for (const storeDir of version === undefined ? [] : virtualStoreDirs) {
    if (await exists(storeDir)) {
      existingStoreDirs.push(storeDir);
    }
  }

  if (existingStoreDirs.length > 0) {
    if (!(await isDeclaredConsumerDependency(consumerPath, packageName))) {
      verbose(
        `[inject] ${storeKindLabel(storeKind)}: ${packageName} is not declared by the consumer, skipping virtual store scan`
      );
      return directPath;
    }

    if (storeKind === "yarn-pnpm") {
      const matches: string[] = [];
      for (const storeDir of existingStoreDirs) {
        verbose(`[inject] yarn-pnpm: scanning ${relative(consumerPath, storeDir) || "."} for ${packageName}`);
        const candidate = await resolveYarnPnpmCandidate(
          storeDir,
          packageName,
          version
        );
        if (candidate) {
          matches.push(candidate);
        }
      }
      const candidate = requireSingleVirtualStoreCandidate(packageName, storeKind, matches);
      if (candidate) {
        verbose(`[inject] yarn-pnpm: found in virtual store → ${candidate}`);
        if (options.repairMissingLink) {
          await repairMissingVirtualStoreLink(directPath, candidate, packageName, storeKind);
        }
        return candidate;
      }
    }

    if (storeKind === "pnpm") {
      const encodedName = packageName.replaceAll("/", "+");

      for (const pnpmDir of existingStoreDirs) {
        verbose(`[inject] pnpm: scanning ${relative(consumerPath, pnpmDir) || "."} for ${packageName}`);

        // Try exact version match first
        if (version) {
          const exactEntry = `${encodedName}@${version}`;
          const candidate = await resolvePnpmCandidate(
            pnpmDir,
            packageName,
            version,
            join(pnpmDir, exactEntry, "node_modules", packageName)
          );
          if (candidate) {
            verbose(`[inject] pnpm: exact version match in virtual store → ${candidate}`);
            if (options.repairMissingLink) {
              await repairMissingVirtualStoreLink(directPath, candidate, packageName, storeKind);
            }
            return candidate;
          }
        }

        // Fall back to a peer-suffixed match for the requested version, if present.
        const entries = await readdir(pnpmDir);
        const matches: string[] = [];
        for (const entry of entries) {
          if (matchesPnpmPackageEntry(encodedName, version, entry)) {
            const candidate = await resolvePnpmCandidate(
              pnpmDir,
              packageName,
              version,
              join(pnpmDir, entry, "node_modules", packageName)
            );
            if (candidate) {
              matches.push(candidate);
            }
          }
        }
        const candidate = requireSingleVirtualStoreCandidate(packageName, storeKind, matches);
        if (candidate) {
          verbose(`[inject] pnpm: found in virtual store → ${candidate}`);
          if (options.repairMissingLink) {
            await repairMissingVirtualStoreLink(directPath, candidate, packageName, storeKind);
          }
          return candidate;
        }
      }
    }
  }

  // Fall back to direct path. That's expected for a package the consumer doesn't
  // depend on yet (linking a brand-new dependency), so only warn when the
  // package is declared but missing: then an install was skipped or broken.
  if (options.warnOnFallback !== false) {
    if (await isDeclaredConsumerDependency(consumerPath, packageName)) {
      const pmName = storeKind === "pnpm" ? "pnpm" : "yarn";
      consola.warn(
        `${packageName} is in package.json but not installed in the ${storeKindLabel(storeKind)} virtual store, ` +
        `so Knarr is linking it at node_modules/${packageName} directly. ` +
        `Run \`${pmName} install\` and then \`knarr add ${packageName}\` to update the installed copy instead.`
      );
    } else {
      verbose(`[inject] ${storeKindLabel(storeKind)}: ${packageName} not installed yet, linking at node_modules/${packageName}`);
    }
  }
  return directPath;
}

function storeKindLabel(kind: "pnpm" | "yarn-pnpm"): string {
  return kind === "pnpm" ? "pnpm" : "Yarn pnpm-linker";
}

async function resolveBunTarget(
  consumerPath: string,
  directPath: string,
  packageName: string
): Promise<string> {
  try {
    const linkStat = await lstat(directPath);
    if (!linkStat.isSymbolicLink()) return directPath;
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") return directPath;
    throw err;
  }

  const realPath = await realpath(directPath).catch((err: unknown) => {
    if (isNodeError(err) && err.code === "ENOENT") return null;
    throw err;
  });
  if (realPath === null) return directPath;
  if (
    !(await isInBunStore(consumerPath, realPath)) &&
    !(await isInBunStore(await findInstallRoot(consumerPath), realPath))
  ) {
    throw new Error(
      `Refusing to inject ${packageName}: Bun target resolves outside the local node_modules/.bun store (${realPath})`
    );
  }

  // Direct node_modules/<pkg> link: name only (see the pnpm case in resolveInjectionTarget).
  await validateResolvedPackageIdentity(realPath, packageName, undefined, "Bun isolated");
  verbose(`[inject] Bun isolated: resolved symlink → ${realPath}`);
  return realPath;
}

async function isInBunStore(ownerDir: string, targetPath: string): Promise<boolean> {
  const storeDir = join(ownerDir, "node_modules", ".bun");
  if (!(await isLocalVirtualStoreDir(ownerDir, storeDir))) return false;
  return isPathInside(await realpath(storeDir).catch(() => storeDir), targetPath);
}

async function resolvePackageEntrySymlink(
  linkPath: string
): Promise<string | null> {
  const linkStat = await lstat(linkPath);
  if (!linkStat.isSymbolicLink()) return null;
  return realpath(linkPath);
}

async function validateResolvedPackageIdentity(
  targetDir: string,
  packageName: string,
  version: string | undefined,
  storeKind: "pnpm" | "yarn-pnpm" | "Bun isolated"
): Promise<void> {
  const label = storeKind === "Bun isolated" ? storeKind : storeKindLabel(storeKind);
  const pkg = await readPackageJson(targetDir);
  if (!pkg) return;
  if (pkg.name && pkg.name !== packageName) {
    throw new Error(
      `Refusing to inject ${packageName}: ${label} target contains package "${pkg.name}"`
    );
  }
  if (version && pkg.version && pkg.version !== version) {
    throw new Error(
      `Refusing to inject ${packageName}@${version}: ${label} target contains version ${pkg.version}`
    );
  }
}

async function repairMissingVirtualStoreLink(
  directPath: string,
  targetDir: string,
  packageName: string,
  storeKind: "pnpm" | "yarn-pnpm"
): Promise<void> {
  let removeDanglingSymlink = false;
  try {
    const directStat = await lstat(directPath);
    if (!directStat.isSymbolicLink()) return;
    removeDanglingSymlink = true;
  } catch (err) {
    if (!isNodeError(err) || err.code !== "ENOENT") throw err;
  }

  const linkParent = dirname(directPath);
  if (isDryRun()) {
    const targetRelative = relative(linkParent, targetDir);
    verbose(
      `[inject] ${storeKindLabel(storeKind)}: would restore node_modules symlink for ${packageName} → ${targetRelative}`
    );
    recordMutation({
      type: "write",
      path: directPath,
      dest: targetDir,
      detail: `${storeKindLabel(storeKind)} package symlink`,
    });
    return;
  }

  const isWindows = platform() === "win32";
  await ensureDir(linkParent);
  const linkParentReal = await realpath(linkParent).catch(() => linkParent);
  const targetRelative = relative(linkParentReal, targetDir);
  verbose(
    `[inject] ${storeKindLabel(storeKind)}: restoring node_modules symlink for ${packageName} → ${targetRelative}`
  );
  if (removeDanglingSymlink) {
    await rm(directPath, { force: true });
  }
  await symlink(
    isWindows ? targetDir : targetRelative,
    directPath,
    isWindows ? "junction" : "dir"
  );
}

async function resolvePnpmCandidate(
  pnpmDir: string,
  packageName: string,
  version: string | undefined,
  candidatePath: string
): Promise<string | null> {
  if (!isPnpmVirtualStorePackagePathFromRoot(pnpmDir, packageName, candidatePath)) {
    return null;
  }

  try {
    const [pnpmRoot, realPath] = await Promise.all([
      realpath(pnpmDir),
      realpath(candidatePath),
    ]);
    if (!isPnpmVirtualStorePackagePathFromRoot(pnpmRoot, packageName, realPath)) {
      throw new Error(
        `Refusing to inject ${packageName}: virtual store candidate resolves outside a configured pnpm virtual store (${realPath})`
      );
    }
    await validateResolvedPackageIdentity(realPath, packageName, version, "pnpm");
    return realPath;
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") return null;
    throw err;
  }
}

async function resolveYarnPnpmCandidate(
  storeDir: string,
  packageName: string,
  version: string | undefined
): Promise<string | null> {
  const entries = await readdir(storeDir);
  const matches: string[] = [];
  for (const entry of entries) {
    const candidatePath = join(storeDir, entry, "package");
    const pkg = await readPackageJson(candidatePath);
    if (!pkg || pkg.name !== packageName) continue;
    if (version && pkg.version !== version) continue;

    const [storeRoot, realPath] = await Promise.all([
      realpath(storeDir),
      realpath(candidatePath),
    ]);
    if (!isYarnPnpmStorePackagePathFromRoot(storeRoot, realPath)) {
      throw new Error(
        `Refusing to inject ${packageName}: virtual store candidate resolves outside a configured Yarn pnpm-linker virtual store (${realPath})`
      );
    }
    matches.push(realPath);
  }
  return requireSingleVirtualStoreCandidate(packageName, "yarn-pnpm", matches);
}

function matchesPnpmPackageEntry(
  encodedName: string,
  version: string | undefined,
  entry: string
): boolean {
  if (!version) return entry.startsWith(`${encodedName}@`);

  const exactEntry = `${encodedName}@${version}`;
  return entry === exactEntry || entry.startsWith(`${exactEntry}_`);
}

function requireSingleVirtualStoreCandidate(
  packageName: string,
  storeKind: "pnpm" | "yarn-pnpm",
  matches: string[]
): string | null {
  if (matches.length <= 1) return matches[0] ?? null;
  throw new Error(
    `Refusing to repair ${packageName}: multiple ${storeKindLabel(storeKind)} virtual-store entries match. Run your package manager's install command, then try again.`
  );
}

async function getPnpmVirtualStoreDirs(consumerPath: string): Promise<string[]> {
  const nodeModulesDir = join(consumerPath, "node_modules");
  const dirs: string[] = [];
  const defaultDir = join(nodeModulesDir, ".pnpm");
  if (await isLocalVirtualStoreDir(consumerPath, defaultDir)) {
    dirs.push(defaultDir);
  }

  const configured = await readConfiguredPnpmVirtualStoreDir(nodeModulesDir);
  if (!configured) return dirs;

  const configuredDir = isAbsolute(configured)
    ? configured
    : resolve(nodeModulesDir, configured);
  if (!(await isLocalVirtualStoreDir(consumerPath, configuredDir))) {
    verbose(`[inject] pnpm: ignoring external virtualStoreDir ${configuredDir}`);
    return dirs;
  }

  if (!dirs.some((dir) => resolve(dir) === resolve(configuredDir))) {
    dirs.push(configuredDir);
  }
  return dirs;
}

async function getYarnPnpmStoreDirs(
  consumerPath: string,
  configured: string | null
): Promise<string[]> {
  const nodeModulesDir = join(consumerPath, "node_modules");
  const dirs: string[] = [];
  const defaultDir = join(nodeModulesDir, ".store");
  if (await isLocalVirtualStoreDir(consumerPath, defaultDir)) {
    dirs.push(defaultDir);
  }

  if (!configured) return dirs;

  const configuredDir = isAbsolute(configured)
    ? configured
    : resolve(consumerPath, configured);
  if (!(await isLocalVirtualStoreDir(consumerPath, configuredDir))) {
    verbose(`[inject] yarn-pnpm: ignoring external pnpmStoreFolder ${configuredDir}`);
    return dirs;
  }

  if (!dirs.some((dir) => resolve(dir) === resolve(configuredDir))) {
    dirs.push(configuredDir);
  }
  return dirs;
}

async function isLocalVirtualStoreDir(
  consumerPath: string,
  storeDir: string
): Promise<boolean> {
  const consumerRoot = await realpath(consumerPath).catch(() => resolve(consumerPath));
  const storeRoot = await realpath(storeDir).catch((err: unknown) => {
    if (isNodeError(err) && err.code === "ENOENT") return resolve(storeDir);
    throw err;
  });
  return isPathInside(consumerRoot, storeRoot);
}

async function readConfiguredPnpmVirtualStoreDir(nodeModulesDir: string): Promise<string | null> {
  try {
    const content = await readFile(join(nodeModulesDir, ".modules.yaml"), "utf-8");
    return pnpmModulesManifestField(content, "virtualStoreDir");
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") return null;
    throw err;
  }
}

async function isPnpmVirtualStorePackageRealPath(
  pnpmDirs: string[],
  packageName: string,
  targetPath: string
): Promise<boolean> {
  for (const pnpmDir of pnpmDirs) {
    try {
      const pnpmRoot = await realpath(pnpmDir);
      if (isPnpmVirtualStorePackagePathFromRoot(pnpmRoot, packageName, targetPath)) {
        return true;
      }
    } catch (err) {
      if (isNodeError(err) && err.code === "ENOENT") continue;
      throw err;
    }
  }
  return false;
}

async function isYarnPnpmStorePackageRealPath(
  storeDirs: string[],
  targetPath: string
): Promise<boolean> {
  for (const storeDir of storeDirs) {
    try {
      const storeRoot = await realpath(storeDir);
      if (isYarnPnpmStorePackagePathFromRoot(storeRoot, targetPath)) {
        return true;
      }
    } catch (err) {
      if (isNodeError(err) && err.code === "ENOENT") continue;
      throw err;
    }
  }
  return false;
}

function isPnpmVirtualStorePackagePathFromRoot(
  pnpmDir: string,
  packageName: string,
  targetPath: string
): boolean {
  if (!isPathInside(pnpmDir, targetPath)) return false;

  const rel = relative(pnpmDir, targetPath).replace(/\\/g, "/");
  const suffix = `node_modules/${packageName}`.replace(/\\/g, "/");
  return rel === suffix || rel.endsWith(`/${suffix}`);
}

function isYarnPnpmStorePackagePathFromRoot(
  storeDir: string,
  targetPath: string
): boolean {
  if (!isPathInside(storeDir, targetPath)) return false;

  const rel = relative(storeDir, targetPath).replace(/\\/g, "/");
  const parts = rel.split("/");
  return parts.length === 2 && parts[1] === "package";
}

/** Whether the consumer's package.json declares packageName in any dependency field. */
export async function isDeclaredConsumerDependency(
  consumerPath: string,
  packageName: string
): Promise<boolean> {
  const manifest = await readManifest(consumerPath);
  if (!manifest) return false;
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some(
    (field) => {
      const deps = objectField(manifest, field);
      return deps !== undefined && Object.hasOwn(deps, packageName);
    }
  );
}

async function readPackageJson(dir: string): Promise<PackageJson | null> {
  const manifest = await readManifest(dir);
  return manifest && asPackageJson(manifest);
}

async function readManifest(dir: string): Promise<JsonObject | null> {
  try {
    const content = await readFile(join(dir, "package.json"), "utf-8");
    return parseJsonObject(content, join(dir, "package.json"));
  } catch (err) {
    if (isNodeError(err) && err.code !== "ENOENT") {
      consola.warn(`Failed to read package.json in ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}
