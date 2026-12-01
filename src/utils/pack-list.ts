import { join, resolve } from "node:path";
import packlist from "npm-packlist";
import type { PackageJson } from "../types.js";
import { resolveBinEntries } from "./bin-linker.js";
import { normalizePath } from "./paths.js";

const NEVER_PUBLISHED_ROOT_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
]);

const NEVER_PUBLISHED_ROOT_DIRS = ["node_modules/", ".git/"];

/**
 * Absolute paths of the files `npm pack` would publish from `packageDir`.
 *
 * npm's own `npm-packlist` decides, so the `files` field with its negations,
 * nested `.npmignore` with a `.gitignore` fallback, npm's always-included and
 * always-excluded names, and its refusal to follow symlinks or junctions out
 * of the package all behave as they do on publish.
 */
export async function resolvePackFiles(
  packageDir: string,
  pkg: PackageJson
): Promise<string[]> {
  const absDir = resolve(packageDir);
  const relFiles = await packlist({
    path: absDir,
    isProjectRoot: true,
    package: {
      files: pkg.files,
      main: pkg.main,
      browser: typeof pkg.browser === "string" ? pkg.browser : undefined,
      bin: resolveBinEntries(pkg),
    },
  });
  return relFiles
    .map((rel) => normalizePath(rel))
    .filter(isPublishableFromDirWithoutManifest)
    .map((rel) => join(absDir, rel));
}

function isPublishableFromDirWithoutManifest(rel: string): boolean {
  if (NEVER_PUBLISHED_ROOT_FILES.has(rel)) return false;
  return !NEVER_PUBLISHED_ROOT_DIRS.some((dir) => rel.startsWith(dir));
}
