import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
  constants,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, isAbsolute, join, dirname, relative, resolve, parse as parsePath } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import pLimit from "./concurrency.js";
import { availableParallelism } from "node:os";
import { isDryRun } from "./logger.js";
import { verbose } from "./logger.js";
import { recordMutation } from "./dry-run.js";
import { UserError } from "./user-error.js";

/** Concurrency limit for parallel file I/O, auto-tuned to available CPUs */
const ioLimit = pLimit(Math.max(availableParallelism(), 8));

/** Type guard for Node.js system errors with an error code */
export function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

export function isPathInside(parentDir: string, childPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(childPath));
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

async function realPathAllowingMissing(path: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(await realpath(current), ...missing);
    } catch (err) {
      const parent = dirname(current);
      if (!isNodeError(err) || err.code !== "ENOENT" || parent === current) throw err;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

export async function resolvesInside(root: string, target: string): Promise<boolean> {
  return isPathInside(
    await realPathAllowingMissing(root),
    await realPathAllowingMissing(target)
  );
}

export async function assertInsideProject(projectDir: string, path: string): Promise<void> {
  if (await resolvesInside(projectDir, path)) return;
  const real = await realPathAllowingMissing(path);
  throw new UserError(`Refusing to use ${path}: it is a link to ${real}, outside the project.`, [
    "Replace the link with a real directory, then run the command again.",
  ]);
}

// ── Reflink support cache ──
// Caches whether CoW reflinks work on each volume root, so the first failed
// FICLONE_FORCE is the only slow one. Inspired by Bun's per-directory
// syscall failure caching (has_ioctl_ficlone_failed, etc.)

const reflinkSupported = new Map<string, boolean>();

function volumeRoot(filePath: string): string {
  const { root } = parsePath(filePath);
  return root || "/";
}

/**
 * Copy a file using CoW (reflink) when available, with per-volume caching.
 *
 * On the first copy per volume, tries COPYFILE_FICLONE_FORCE to probe
 * for reflink support. If it fails, caches the result and all subsequent
 * copies on that volume go straight to a plain copy — no wasted syscalls.
 *
 * Writes to a temp sibling and renames it over `dest`, so `dest` always gets a
 * new inode. Package managers (pnpm, Bun) hardlink installed files to a global
 * store; overwriting in place would change every project sharing that inode.
 */
export async function copyWithCoW(
  src: string,
  dest: string,
  options?: { ensureParent?: boolean }
): Promise<void> {
  if (isDryRun()) {
    verbose(`[dry-run] would copy ${src} → ${dest}`);
    recordMutation({ type: "copy", path: src, dest });
    return;
  }
  if (options?.ensureParent !== false) {
    await mkdir(dirname(dest), { recursive: true });
  }

  const tmp = `${dest}${COPY_TEMP_MARKER}${process.pid}-${randomUUID()}`;
  try {
    await copyToFreshFile(src, tmp, volumeRoot(dest));
    await renameOverLockedTarget(tmp, dest, { clearReadOnlyTarget: true });
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

const COPY_TEMP_MARKER = ".knarr-tmp-";
const COPY_TEMP_PATTERN = /\.knarr-tmp-(\d+)-[0-9a-f-]{36}$/;

export const INJECTED_MARKER = ".knarr-injected";

function isInFlightCopyTemp(path: string): boolean {
  const pid = COPY_TEMP_PATTERN.exec(path)?.[1];
  if (pid === undefined) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return isNodeError(err) && err.code === "EPERM";
  }
}

const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 300, 400];
const WINDOWS_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

async function renameOverLockedTarget(
  from: string,
  to: string,
  options: { clearReadOnlyTarget?: boolean } = {}
): Promise<void> {
  let triedClearingReadOnly = false;
  for (const delay of RENAME_RETRY_DELAYS_MS) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      // Windows refuses to replace a file another process opened without FILE_SHARE_DELETE until it closes it.
      if (process.platform !== "win32" || !isNodeError(err) || !WINDOWS_LOCK_CODES.has(err.code ?? "")) throw err;
      if (options.clearReadOnlyTarget === true && !triedClearingReadOnly) {
        triedClearingReadOnly = true;
        if (await clearReadOnlyAttribute(to)) continue;
      }
      await sleep(delay);
    }
  }
  await rename(from, to);
}

// Windows cannot replace a file carrying FILE_ATTRIBUTE_READONLY, and waiting never clears it.
async function clearReadOnlyAttribute(path: string): Promise<boolean> {
  try {
    const stats = await lstat(path);
    if (!stats.isFile() || (stats.mode & 0o200) !== 0) return false;
    await chmod(path, stats.mode | 0o200);
    return true;
  } catch {
    return false;
  }
}

async function copyToFreshFile(src: string, dest: string, root: string): Promise<void> {
  const supportsReflink = reflinkSupported.get(root);

  if (supportsReflink === false) {
    await copyFile(src, dest);
    return;
  }

  if (supportsReflink === true) {
    await copyFile(src, dest, constants.COPYFILE_FICLONE);
    return;
  }

  try {
    await copyFile(src, dest, constants.COPYFILE_FICLONE_FORCE);
    reflinkSupported.set(root, true);
  } catch {
    reflinkSupported.set(root, false);
    verbose(`[copy] reflink not supported on ${root}, using plain copy`);
    await copyFile(src, dest);
  }
}

/**
 * Recursively collect all file paths in a directory.
 * Uses Node 22+ recursive readdir with withFileTypes to avoid separate stat calls.
 */
export async function collectFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

export interface IncrementalCopyOptions {
  /** Force copy all files, bypassing hash comparison */
  force?: boolean;
  emptyDest?: boolean;
}

function ancestorDirs(relPaths: string[]): string[] {
  const dirs = new Set<string>();
  for (const rel of relPaths) {
    for (let dir = dirname(rel); dir !== "." && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
  }
  return [...dirs].sort((a, b) => a.length - b.length);
}

async function lstatIfExists(path: string): Promise<Stats | null> {
  return lstat(path).catch((err: unknown) => {
    if (isNodeError(err) && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  });
}

async function removeConflict(path: string, options: { recursive: boolean }): Promise<void> {
  if (isDryRun()) recordMutation({ type: "remove", path });
  else await rm(path, { recursive: options.recursive, force: true });
}

async function removeDestinationConflicts(destDir: string, relPaths: string[]): Promise<void> {
  for (const dir of ancestorDirs(relPaths)) {
    const path = join(destDir, dir);
    const info = await lstatIfExists(path);
    if (info && !info.isDirectory()) await removeConflict(path, { recursive: false });
  }
  await Promise.all(
    relPaths.map((rel) =>
      ioLimit(async () => {
        const path = join(destDir, rel);
        const info = await lstatIfExists(path);
        if (info && !info.isFile()) await removeConflict(path, { recursive: info.isDirectory() });
      })
    )
  );
}

async function collectFilesOutsideNodeModules(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return e.name === "node_modules" ? [] : collectFilesOutsideNodeModules(path);
      return e.isFile() ? [path] : [];
    })
  );
  return nested.flat();
}

const COMPARE_CHUNK = 1024 * 1024;

async function sameContent(a: string, b: string, size: number): Promise<boolean> {
  if (size <= COMPARE_CHUNK) {
    const [bufA, bufB] = await Promise.all([readFile(a), readFile(b)]);
    return bufA.equals(bufB);
  }
  const fileA = await open(a, "r");
  try {
    const fileB = await open(b, "r");
    try {
      const bufA = Buffer.allocUnsafe(COMPARE_CHUNK);
      const bufB = Buffer.allocUnsafe(COMPARE_CHUNK);
      for (let position = 0; ; position += COMPARE_CHUNK) {
        const [readA, readB] = await Promise.all([
          fileA.read(bufA, 0, COMPARE_CHUNK, position),
          fileB.read(bufB, 0, COMPARE_CHUNK, position),
        ]);
        if (readA.bytesRead !== readB.bytesRead) return false;
        if (readA.bytesRead === 0) return true;
        if (!bufA.subarray(0, readA.bytesRead).equals(bufB.subarray(0, readB.bytesRead))) {
          return false;
        }
      }
    } finally {
      await fileB.close();
    }
  } finally {
    await fileA.close();
  }
}

export interface TreeDiff {
  missing: string[];
  modified: string[];
  extra: string[];
  unchanged: number;
}

export function isExecutable({ mode }: { mode: number }): boolean {
  return (mode & 0o111) !== 0;
}

async function compareFile(rel: string, srcFile: string, destFile: string): Promise<"same" | "missing" | "modified"> {
  try {
    const [srcStat, destStat] = await Promise.all([stat(srcFile), lstat(destFile)]);
    if (!destStat.isFile()) {
      verbose(`[copy] ${rel} (destination is not a file)`);
      return "modified";
    }
    if (srcStat.size !== destStat.size) {
      verbose(`[copy] ${rel} (size differs: ${srcStat.size} vs ${destStat.size})`);
      return "modified";
    }
    if (isExecutable(srcStat) && !isExecutable(destStat)) {
      verbose(`[copy] ${rel} (became executable)`);
      return "modified";
    }
    if (await sameContent(srcFile, destFile, srcStat.size)) {
      verbose(`[skip] ${rel} (unchanged)`);
      return "same";
    }
    verbose(`[copy] ${rel} (content differs)`);
    return "modified";
  } catch (err) {
    if (isNodeError(err) && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      verbose(`[copy] ${rel} (new file)`);
      return "missing";
    }
    throw err;
  }
}

async function findLinkedDirs(destDir: string, relPaths: string[]): Promise<Set<string>> {
  const dirs = ancestorDirs(relPaths);
  const linked = await Promise.all(
    dirs.map((dir) => ioLimit(async () => (await lstatIfExists(join(destDir, dir)))?.isSymbolicLink() ?? false))
  );
  return new Set(dirs.filter((_dir, i) => linked[i]));
}

/**
 * Compare destDir against srcDir by file list, size, then bytes. `missing` and `modified`
 * are what `incrementalCopy` would copy, `extra` is what it would remove, all relative to
 * their directory. A `node_modules` directory in destDir belongs to the package manager,
 * so it is never walked and its files are never `extra`. A symlink or junction in destDir
 * is never followed, so the files under it are `missing`.
 */
export async function diffTrees(
  srcDir: string,
  destDir: string,
  options: IncrementalCopyOptions = {}
): Promise<TreeDiff> {
  const destFilesPromise = options.emptyDest
    ? Promise.resolve([] as string[])
    : collectFilesOutsideNodeModules(destDir).catch((err) => {
      if (isNodeError(err) && err.code === "ENOENT") return [] as string[];
      throw err;
    });
  const [srcFiles, destFiles] = await Promise.all([collectFiles(srcDir), destFilesPromise]);

  const relPaths = srcFiles.map((f) => relative(srcDir, f));
  const linkedDirs = options.emptyDest ? new Set<string>() : await findLinkedDirs(destDir, relPaths);
  const isUnderLink = (rel: string): boolean => {
    for (let dir = dirname(rel); dir !== "."; dir = dirname(dir)) if (linkedDirs.has(dir)) return true;
    return false;
  };

  const diff: TreeDiff = { missing: [], modified: [], extra: [], unchanged: 0 };
  await Promise.all(
    relPaths.map((rel) =>
      ioLimit(async () => {
        let comparison: "same" | "missing" | "modified";
        if (options.emptyDest || isUnderLink(rel)) {
          verbose(`[copy] ${rel} (new file)`);
          comparison = "missing";
        } else if (options.force) {
          verbose(`[copy] ${rel} (forced)`);
          comparison = "modified";
        } else {
          comparison = await compareFile(rel, join(srcDir, rel), join(destDir, rel));
        }
        if (comparison === "same") diff.unchanged++;
        else diff[comparison].push(rel);
      })
    )
  );

  const srcRelPaths = new Set(relPaths);
  for (const destFile of destFiles) {
    const rel = relative(destDir, destFile);
    if (!srcRelPaths.has(rel) && rel !== INJECTED_MARKER && !isInFlightCopyTemp(destFile)) {
      diff.extra.push(rel);
    }
  }
  return diff;
}

/**
 * Incrementally copy files from src to dest directory.
 * Only copies files whose content has changed (stat size check + hash comparison).
 * Also removes files in dest that don't exist in src.
 * Returns the number of files actually copied.
 */
export async function incrementalCopy(
  srcDir: string,
  destDir: string,
  options: IncrementalCopyOptions = {}
): Promise<{ copied: number; removed: number; skipped: number }> {
  const found = await diffTrees(srcDir, destDir, options);

  await Promise.all(
    found.extra.map((rel) =>
      ioLimit(async () => {
        const destFile = join(destDir, rel);
        verbose(`[remove] ${rel} (no longer in source)`);
        if (isDryRun()) {
          recordMutation({ type: "remove", path: destFile });
        } else {
          await rm(destFile, { force: true }).catch((err: unknown) => {
            if (
              isNodeError(err) &&
              (
                err.code === "ENOENT" ||
                err.code === "ENOTDIR" ||
                err.code === "EISDIR" ||
                err.code === "ERR_FS_EISDIR"
              )
            ) {
              return;
            }
            throw err;
          });
        }
      })
    )
  );
  if (!isDryRun()) await removeEmptiedDirs(destDir, found.extra.map((rel) => join(destDir, rel)));

  const diff =
    found.extra.length > 0 && !isDryRun()
      ? { ...(await diffTrees(srcDir, destDir, options)), extra: found.extra }
      : found;

  const changed = [...diff.missing, ...diff.modified];
  if (!options.emptyDest) await removeDestinationConflicts(destDir, changed);
  await Promise.all(changed.map((rel) => ioLimit(() => copyWithCoW(join(srcDir, rel), join(destDir, rel)))));

  return {
    copied: diff.missing.length + diff.modified.length,
    removed: diff.extra.length,
    skipped: diff.unchanged,
  };
}

async function removeEmptiedDirs(root: string, removedFiles: string[]): Promise<void> {
  const dirs = new Set<string>();
  for (const file of removedFiles) {
    for (let dir = dirname(file); relative(root, dir) !== "" && isPathInside(root, dir); dir = dirname(dir)) {
      dirs.add(dir);
    }
  }
  const deepestFirst = [...dirs].sort((a, b) => b.length - a.length);
  for (const dir of deepestFirst) {
    try {
      await rmdir(dir);
      verbose(`[remove] ${relative(root, dir)}/ (empty)`);
    } catch (err) {
      if (isNodeError(err) && ["ENOTEMPTY", "EEXIST", "ENOENT", "ENOTDIR", "EPERM", "EBUSY"].includes(err.code ?? "")) {
        continue;
      }
      throw err;
    }
  }
}

/**
 * Move a directory, handling cross-filesystem (EXDEV) scenarios.
 * Tries rename first (fast, atomic on same FS), falls back to cp+rm.
 */
export async function moveDir(src: string, dest: string): Promise<void> {
  if (isDryRun()) {
    verbose(`[dry-run] would move ${src} → ${dest}`);
    recordMutation({ type: "move", path: src, dest });
    return;
  }
  try {
    await renameOverLockedTarget(src, dest);
  } catch (err) {
    if (isNodeError(err) && err.code === "EXDEV") {
      await cp(src, dest, { recursive: true, verbatimSymlinks: true });
      await rm(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

/** Remove a directory recursively, no error if it doesn't exist */
export async function removeDir(dir: string): Promise<void> {
  if (isDryRun()) {
    verbose(`[dry-run] would remove ${dir}`);
    recordMutation({ type: "remove", path: dir });
    return;
  }
  await rm(dir, { recursive: true, force: true });
}

/** Ensure a directory exists */
export async function ensureDir(dir: string): Promise<void> {
  if (isDryRun()) {
    verbose(`[dry-run] would ensure dir ${dir}`);
    recordMutation({ type: "mkdir", path: dir });
    return;
  }
  try {
    await mkdir(dir, { recursive: true });
  } catch (err) {
    if (isNodeError(err) && (err.code === "EEXIST" || err.code === "ENOTDIR")) {
      const file = err.code === "EEXIST" ? dir : await firstFileAncestor(dir);
      throw new UserError(
        `Cannot create the directory ${dir}: ${file} is a file.`,
        [`Delete or rename ${file}, then run the command again.`],
        { cause: err }
      );
    }
    throw err;
  }
}

async function firstFileAncestor(dir: string): Promise<string> {
  for (let current = dirname(dir); current !== dirname(current); current = dirname(current)) {
    const info = await stat(current).catch(() => undefined);
    if (info && !info.isDirectory()) return current;
  }
  return dir;
}

/** Ensure a directory exists with private permissions (0o700). */
export async function ensurePrivateDir(dir: string): Promise<void> {
  if (isDryRun()) {
    verbose(`[dry-run] would ensure private dir ${dir}`);
    recordMutation({ type: "mkdir", path: dir });
    return;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** Check if a path exists */
export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Write a file atomically by writing to a temp file then renaming.
 * Prevents corruption if the process crashes mid-write.
 */
export async function atomicWriteFile(
  filePath: string,
  data: string
): Promise<void> {
  if (isDryRun()) {
    verbose(`[dry-run] would write ${filePath}`);
    recordMutation({ type: "write", path: filePath });
    return;
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  const replaced = process.platform === "win32" ? null : await stat(filePath).catch(() => null);
  try {
    await writeFile(tmpPath, data, replaced ? { mode: replaced.mode & 0o777 } : {});
    if (replaced) await chmod(tmpPath, replaced.mode & 0o777);
    await renameOverLockedTarget(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true });
    throw err;
  }
}

/** Calculate the total size of all files in a directory (recursive). */
export async function dirSize(dir: string): Promise<number> {
  try {
    const files = await collectFiles(dir);
    const stats = await Promise.all(
      files.map((f) => stat(f).then((s) => s.size).catch(() => 0))
    );
    return stats.reduce((sum, s) => sum + s, 0);
  } catch {
    return 0;
  }
}

/** Copy an entire directory recursively using native fs.cp */
export async function copyDir(src: string, dest: string): Promise<void> {
  if (isDryRun()) {
    verbose(`[dry-run] would copy directory ${src} → ${dest}`);
    recordMutation({ type: "copy", path: src, dest });
    return;
  }
  const isLink = (await lstat(src)).isSymbolicLink();
  const isWindowsLink = process.platform === "win32" && isLink;
  if (isWindowsLink && !(await stat(src).catch(() => null))) {
    // Windows link types are fixed at creation, and fs.cp makes a file link
    // when the target is missing. That link stays broken once it returns.
    await copyLinkAsJunction(src, dest);
    return;
  }
  try {
    await cp(src, dest, { recursive: true, verbatimSymlinks: !isLink });
  } catch (err) {
    // Windows without symlink privilege (no Developer Mode, not elevated):
    // fs.cp recreates a top-level directory link with symlink(), which fails
    // with EPERM even when the source is a junction (npm `file:` deps are).
    // Junctions need no privilege, so recreate the link as one.
    if (!isWindowsLink || !isNodeError(err) || err.code !== "EPERM" || err.syscall !== "symlink") throw err;
    if (!(await stat(src)).isDirectory()) throw err;
    await copyLinkAsJunction(src, dest);
  }
}

async function copyLinkAsJunction(src: string, dest: string): Promise<void> {
  const target = await realpath(src).catch(async () => resolve(dirname(src), await readlink(src)));
  await mkdir(dirname(dest), { recursive: true });
  await symlink(target, dest, "junction");
}
