import { join, posix, resolve } from "node:path";
import packlist from "npm-packlist";
import { isJsonObject, ownRecord } from "./json.js";
import { findClaimingWorkspaceRoot } from "./workspace.js";
import { normalizePath } from "./paths.js";

const NEVER_PUBLISHED_ROOT_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
]);

const NEVER_PUBLISHED_ROOT_DIRS = ["node_modules/", ".git/", ".knarr/"];

/**
 * Absolute paths of the files `npm pack` would publish from `packageDir`.
 *
 * npm's own `npm-packlist` decides, so the `files` field with its negations,
 * nested `.npmignore` with a `.gitignore` fallback, npm's always-included and
 * always-excluded names, and its refusal to follow symlinks or junctions out
 * of the package all behave as they do on publish. Inside an npm or Yarn
 * workspace, the ignore files of the workspace root and the directories
 * between it and the package apply too, as they do for `npm pack`. Pass
 * `workspaceIgnores: false` for a build output directory such as
 * `publishConfig.directory`, which `npm pack` never packs.
 */
export async function resolvePackFiles(
  packageDir: string,
  pkg: PackManifest,
  { workspaceIgnores = true }: { workspaceIgnores?: boolean } = {}
): Promise<string[]> {
  const absDir = resolve(packageDir);
  const workspaceRoot = workspaceIgnores ? await findClaimingWorkspaceRoot(absDir) : null;
  const workspace = workspaceRoot === null
    ? undefined
    : { path: absDir, prefix: workspaceRoot, workspaces: [absDir] };
  const relFiles = await packlist({
    path: absDir,
    isProjectRoot: true,
    package: {
      files: filesField(pkg),
      main: typeof pkg.main === "string" ? pkg.main : undefined,
      browser: typeof pkg.browser === "string" ? pkg.browser : undefined,
      bin: binTargets(pkg),
    },
  }, workspace);
  return relFiles
    .map((rel) => normalizePath(rel))
    .filter(isPublishable)
    .map((rel) => join(absDir, rel));
}

export interface PackManifest {
  name?: unknown;
  files?: unknown;
  main?: unknown;
  browser?: unknown;
  bin?: unknown;
}

function filesField(pkg: PackManifest): string[] | undefined {
  const files = pkg.files;
  if (files === undefined) return undefined;
  if (Array.isArray(files) && files.every((entry) => typeof entry === "string")) {
    return files;
  }
  throw new Error(
    `${typeof pkg.name === "string" ? `${pkg.name}'s ` : ""}package.json "files" must be an array of strings, so Knarr can't tell which files to publish`
  );
}

function binTargets(pkg: PackManifest): Record<string, string> {
  const targets = ownRecord<string>();
  const bin = isJsonObject(pkg.bin) ? pkg.bin : { bin: pkg.bin };
  for (const [name, target] of Object.entries(bin)) {
    if (typeof target !== "string") continue;
    const clean = posix.join("/", target.replaceAll("\\", "/")).slice(1);
    if (clean) targets[name] = clean;
  }
  return targets;
}

function isPublishable(rel: string): boolean {
  if (NEVER_PUBLISHED_ROOT_FILES.has(rel)) return false;
  return !NEVER_PUBLISHED_ROOT_DIRS.some((dir) => rel.startsWith(dir));
}
