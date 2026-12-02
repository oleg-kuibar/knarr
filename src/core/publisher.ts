import { readFile, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { delimiter, join, relative, dirname, resolve } from "node:path";
import { killProcessTree, spawnShell } from "../utils/shell.js";
import { platform } from "node:os";
import { consola } from "../utils/console.js";
import pLimit from "../utils/concurrency.js";
import { availableParallelism } from "node:os";
import type { PackageJson, KnarrMeta } from "../types.js";
import { getKnarrHome, getStoreEntryPath, getStoreHistoryPath } from "../utils/paths.js";
import { resolvePackFiles } from "../utils/pack-list.js";
import { computeContentHash } from "../utils/hash.js";
import { copyWithCoW, ensureDir, ensurePrivateDir, removeDir, moveDir, exists, atomicWriteFile } from "../utils/fs.js";
import { readMeta, publishTempDir } from "./store.js";
import { withFileLock } from "../utils/lockfile.js";
import type { Catalogs } from "../utils/workspace.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { recordMutation } from "../utils/dry-run.js";
import { validatePackageIdentity } from "../utils/validators.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { asPackageJson, parseJsonObject, readJsonObject } from "../utils/json.js";
import { loadKnarrConfig } from "../utils/config.js";
import { enforcePreflight } from "../utils/preflight.js";
import type { PreflightMode } from "../utils/preflight.js";

export interface PublishOptions {
  allowPrivate?: boolean;
  /** Whether to run prepack/postpack lifecycle hooks (default: true) */
  runScripts?: boolean;
  /** Force publish, bypassing hash comparison */
  force?: boolean;
  /** Max historical builds to keep (default: package.json#knarr.historyLimit, else 3). Set to 0 to disable. */
  historyLimit?: number;
  /** Pre-flight checks before anything is written: "enforce" rejects on an error, "report" logs. Omitted runs none. */
  preflight?: PreflightMode;
}

export interface PublishResult {
  name: string;
  version: string;
  fileCount: number;
  /** True when the content hash matched the store, so nothing was written */
  unchanged: boolean;
  contentHash: string;
  /** 8-char hex identifier generated on each successful publish */
  buildId: string;
}

const copyLimit = pLimit(Math.max(availableParallelism(), 8));

/**
 * Publish a package from a directory to the Knarr store.
 *
 * 1. Read package.json, validate name and version
 * 2. Resolve publishable files
 * 3. Compute content hash
 * 4. Skip if hash matches existing store entry
 * 5. Copy files to temp dir, then atomic rename to store
 * 6. Write .knarr-meta.json
 */
export async function publish(
  packageDir: string,
  options: PublishOptions = {}
): Promise<PublishResult> {
  const sourceDir = await realpath(packageDir).catch(() => resolve(packageDir));
  const sourceKey = createHash("sha256").update(sourceDir).digest("hex").slice(0, 16);
  return withFileLock(
    join(getKnarrHome(), "locks", `source-${sourceKey}`),
    () => publishLocked(packageDir, options),
    { waitMs: publishLockWaitMs() }
  );
}

async function publishLocked(
  packageDir: string,
  options: PublishOptions
): Promise<PublishResult> {
  // 1. Read and validate package.json
  const pkgPath = join(packageDir, "package.json");
  let pkgContent: string;
  try {
    pkgContent = await readFile(pkgPath, "utf-8");
  } catch {
    throw new Error(`No package.json found in ${packageDir}`);
  }

  // The library's manifest is untrusted input: its name and version become store paths.
  const pkgObject = parseJsonObject(pkgContent, pkgPath);
  if (typeof pkgObject["name"] !== "string" || !pkgObject["name"]) throw new Error("package.json missing 'name' field");
  if (typeof pkgObject["version"] !== "string" || !pkgObject["version"]) throw new Error("package.json missing 'version' field");
  const pkg = asPackageJson(pkgObject);
  if (!pkg) throw new Error("package.json missing 'name' or 'version' field");
  validatePackageIdentity(pkg.name, pkg.version);

  await runLifecycleHook(packageDir, pkg, "preknarr");

  // Run prepack lifecycle hook (unless --no-scripts)
  if (options.runScripts !== false) {
    await runLifecycleHook(packageDir, pkg, "prepack");
  }

  let result: PublishResult;
  try {
    if (options.preflight) await enforcePreflight(packageDir, options.preflight);
    result = await storePackedFiles(packageDir, pkg, options);
  } catch (err) {
    await runPostHooks(packageDir, pkg, options).catch((hookErr: unknown) => {
      consola.warn(`Post-publish hooks also failed: ${hookErr instanceof Error ? hookErr.message : String(hookErr)}`);
    });
    throw err;
  }
  await runPostHooks(packageDir, pkg, options);

  if (!result.unchanged) {
    consola.success(
      `Published ${result.name}@${result.version} (${result.fileCount} files) [${result.buildId}]`
    );
  }

  return result;
}

async function runPostHooks(packageDir: string, pkg: PackageJson, options: PublishOptions): Promise<void> {
  if (options.runScripts !== false) {
    await runLifecycleHook(packageDir, pkg, "postpack");
  }
  await runLifecycleHook(packageDir, pkg, "postknarr");
}

export interface PublishManifest {
  publishDir: string;
  publishDirHasPackageJson: boolean;
  filePkg: PackageJson | null;
}

export async function resolvePublishManifest(packageDir: string, pkg: PackageJson): Promise<PublishManifest> {
  let publishDir = packageDir;
  if (pkg.publishConfig?.directory) {
    publishDir = resolve(packageDir, pkg.publishConfig.directory);
    try {
      const s = await stat(publishDir);
      if (!s.isDirectory()) {
        throw new Error(`publishConfig.directory "${pkg.publishConfig.directory}" is not a directory`);
      }
    } catch (err) {
      if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`publishConfig.directory "${pkg.publishConfig.directory}" does not exist`, { cause: err });
      }
      throw err;
    }
    verbose(`[publish] Using publishConfig.directory: ${publishDir}`);
  }

  const publishPkgPath = join(publishDir, "package.json");
  const publishDirHasPackageJson = publishDir === packageDir || await exists(publishPkgPath);
  const filePkg = publishDirHasPackageJson
    ? asPackageJson(parseJsonObject(await readFile(publishPkgPath, "utf-8"), publishPkgPath))
    : pkg;
  return { publishDir, publishDirHasPackageJson, filePkg };
}

async function storePackedFiles(
  packageDir: string,
  pkg: PackageJson,
  options: PublishOptions
): Promise<PublishResult> {
  const { publishDir, publishDirHasPackageJson, filePkg } = await resolvePublishManifest(packageDir, pkg);
  if (!filePkg?.name) throw new Error("publish package.json missing 'name' field");
  if (!filePkg.version) throw new Error("publish package.json missing 'version' field");
  validatePackageIdentity(filePkg.name, filePkg.version);
  if (filePkg.private && !options.allowPrivate) {
    throw new Error(
      `Package "${filePkg.name}" is private. Use --private flag to publish private packages.`
    );
  }

  const packListPkg = publishDirHasPackageJson
    ? filePkg
    : { ...filePkg, files: undefined };
  const files = await resolvePackFiles(publishDir, packListPkg, {
    workspaceIgnores: publishDir === packageDir,
  });
  if (files.length === 0) {
    throw new Error("No publishable files found");
  }
  verbose(`[publish] Resolved ${files.length} files for ${filePkg.name}@${filePkg.version}`);

  // 4. Pre-load workspace versions and catalog definitions
  await preloadWorkspaceVersions(filePkg, packageDir);
  await preloadCatalogs(filePkg, packageDir);

  // 5. Compute the content hash from the exact package.json that will land in
  // the store, including workspace/catalog rewrites and publishConfig overrides.
  let processedPkg = rewriteProtocolVersions(filePkg);
  processedPkg = applyPublishConfig(processedPkg);
  const contentOverrides = new Map<string, string | Buffer>();
  if (processedPkg !== filePkg || !publishDirHasPackageJson) {
    contentOverrides.set("package.json", JSON.stringify(processedPkg, null, 2));
  }
  const hashFiles = [...files];
  const hashFileRels = new Set(
    files.map((file) => relative(publishDir, file).replace(/\\/g, "/"))
  );
  for (const rel of contentOverrides.keys()) {
    if (!hashFileRels.has(rel)) hashFiles.push(join(publishDir, rel));
  }
  const contentHash = await computeContentHash(hashFiles, publishDir, contentOverrides);

  const storeEntryDir = getStoreEntryPath(filePkg.name, filePkg.version);
  const upToDate = (meta: KnarrMeta | null): PublishResult | null => {
    if (options.force || meta?.contentHash !== contentHash) return null;
    consola.info(`${filePkg.name}@${filePkg.version} already up to date (no changes since last publish)`);
    return {
      name: filePkg.name,
      version: filePkg.version,
      fileCount: files.length,
      unchanged: true,
      contentHash,
      buildId: meta.buildId ?? "",
    };
  };

  return upToDate(await readMeta(filePkg.name, filePkg.version)) ?? await withFileLock(
    storeEntryDir + ".lock",
    async () => {
      const previousMeta = await readMeta(filePkg.name, filePkg.version);
      const publishedMeanwhile = upToDate(previousMeta);
      if (publishedMeanwhile) return publishedMeanwhile;

      const tmpDir = publishTempDir(storeEntryDir, "tmp");
      const tmpPackageDir = join(tmpDir, "package");
      // Derive buildId from first 8 hex chars of contentHash (after "sha256v2:" prefix)
      const buildId = contentHash.slice(9, 17);

      try {
        await ensurePrivateDir(tmpPackageDir);

        verbose(`[publish] Copying files to temp store...`);

        // Pre-compute and create unique parent directories before parallel copy
        const uniqueDirs = new Set(
          files.map((file) => dirname(join(tmpPackageDir, relative(publishDir, file))))
        );
        await Promise.all([...uniqueDirs].map((d) => ensureDir(d)));

        // Copy files in parallel
        await Promise.all(
          files.map((file) =>
            copyLimit(async () => {
              const rel = relative(publishDir, file);
              const normalizedRel = rel.replace(/\\/g, "/");
              const dest = join(tmpPackageDir, rel);
              const override = contentOverrides.get(normalizedRel);

              if (override !== undefined) {
                await atomicWriteFile(
                  dest,
                  Buffer.isBuffer(override) ? override.toString("utf-8") : override
                );
              } else {
                // Parent dirs already pre-created above
                await copyWithCoW(file, dest, { ensureParent: false });
              }
            })
          )
        );

        // If the manifest was generated or rewritten, ensure it lands in the store
        // even when the file list did not include package.json.
        if (contentOverrides.has("package.json")) {
          await atomicWriteFile(
            join(tmpPackageDir, "package.json"),
            JSON.stringify(processedPkg, null, 2)
          );
        }

        // Write metadata to temp dir
        const meta: KnarrMeta = {
          schemaVersion: 1,
          contentHash,
          publishedAt: new Date().toISOString(),
          sourcePath: packageDir,
          buildId,
        };
        await atomicWriteFile(
          join(tmpDir, ".knarr-meta.json"),
          JSON.stringify(meta, null, 2)
        );

        // Atomic swap: rename old aside, move temp to final, then capture history
        const hadOld = await exists(storeEntryDir);
        const oldDir = publishTempDir(storeEntryDir, "old");
        let oldMoved = false;
        try {
          if (hadOld) {
            await moveDir(storeEntryDir, oldDir);
            oldMoved = !isDryRun();
          }
          await moveDir(tmpDir, storeEntryDir);
        } catch (err) {
          if (oldMoved && (await exists(oldDir))) {
            if (await exists(storeEntryDir)) {
              await removeDir(storeEntryDir);
            }
            await moveDir(oldDir, storeEntryDir);
          }
          throw err;
        }

        // Capture old build to history AFTER the new entry is safely in place.
        // We read from `oldDir` (the renamed aside) so the live entry is never mutated.
        if (hadOld && !isDryRun()) {
          try {
            const oldHistoryDir = join(oldDir, "history");
            if (await exists(oldHistoryDir)) {
              await moveDir(oldHistoryDir, getStoreHistoryPath(filePkg.name, filePkg.version));
            }
            if (previousMeta?.contentHash !== contentHash) {
              const { captureHistory } = await import("./history.js");
              const historyLimit = options.historyLimit ?? (await loadKnarrConfig(packageDir)).historyLimit;
              await captureHistory(filePkg.name, filePkg.version, oldDir, historyLimit);
            }
          } catch (err) {
            verbose(`[publish] History capture failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          await removeDir(oldDir);
        }

        verbose(`[publish] Stored at ${storeEntryDir}`);
      } catch (err) {
        // Clean up temp dir on failure
        await removeDir(tmpDir);
        throw err;
      }

      return {
        name: filePkg.name,
        version: filePkg.version,
        fileCount: files.length,
        unchanged: false,
        contentHash,
        buildId,
      } satisfies PublishResult;
    },
    { staleMs: 60000, waitMs: publishLockWaitMs() }
  );
}

const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647;

function hookTimeoutMs(): number {
  const raw = process.env.KNARR_HOOK_TIMEOUT;
  if (raw === undefined || raw.trim() === "") return DEFAULT_HOOK_TIMEOUT_MS;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TIMER_MS) {
    throw new Error(
      `KNARR_HOOK_TIMEOUT must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}, got "${raw}". Unset it to use the default of ${DEFAULT_HOOK_TIMEOUT_MS}.`
    );
  }
  return ms;
}

function publishLockWaitMs(): number {
  return 4 * hookTimeoutMs() + 60_000;
}

function pathEnvKey(env: NodeJS.ProcessEnv): string {
  if (platform() !== "win32") return "PATH";
  return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path";
}

function setEnvVar(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string
): void {
  if (platform() === "win32") {
    const lowered = key.toLowerCase();
    for (const existingKey of Object.keys(env)) {
      if (existingKey.toLowerCase() === lowered) {
        delete env[existingKey];
      }
    }
  }
  env[key] = value;
}

function buildLifecycleEnv(
  packageDir: string,
  pkg: PackageJson,
  hookName: string,
  script: string
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const key = pathEnvKey(env);
  const existingPath = env[key] ?? "";
  setEnvVar(
    env,
    key,
    [
      join(packageDir, "node_modules", ".bin"),
      existingPath,
    ].filter(Boolean).join(delimiter)
  );

  if (!("INIT_CWD" in env) || !env.INIT_CWD) {
    setEnvVar(env, "INIT_CWD", packageDir);
  }
  setEnvVar(env, "npm_lifecycle_event", hookName);
  setEnvVar(env, "npm_lifecycle_script", script);
  setEnvVar(env, "npm_package_name", pkg.name);
  setEnvVar(env, "npm_package_version", pkg.version);
  return env;
}

/**
 * Run a lifecycle hook script if defined in package.json scripts.
 */
async function runLifecycleHook(
  packageDir: string,
  pkg: PackageJson,
  hookName: string
): Promise<void> {
  const script = pkg.scripts?.[hookName];
  if (!script) return;

  if (isDryRun()) {
    recordMutation({
      type: "lifecycle-skip",
      path: packageDir,
      detail: `${hookName}: ${script}`,
    });
    return;
  }

  const timeoutMs = hookTimeoutMs();
  const command = await resolveLifecycleCommand(packageDir, hookName, script);
  verbose(`[lifecycle] Running ${hookName}: ${command}`);
  return new Promise((resolve, reject) => {
    const env = buildLifecycleEnv(packageDir, pkg, hookName, script);

    const child = spawnShell(command, {
      cwd: packageDir,
      env,
      stdio: "inherit",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child).then(() => {
        reject(new Error(`${hookName} script timed out after ${timeoutMs / 1000}s. Increase KNARR_HOOK_TIMEOUT env var if the script needs more time.`));
      });
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${hookName} script failed with exit code ${code}`));
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`${hookName} script error: ${err.message}`));
    });
  });
}

async function resolveLifecycleCommand(
  packageDir: string,
  hookName: string,
  script: string
): Promise<string> {
  const projectPackageManager = await inspectProjectPackageManager(packageDir);
  const shouldUseYarn = !projectPackageManager.resolve().nodeModulesCompatible;

  return shouldUseYarn ? `yarn run ${hookName}` : script;
}

/** Fields from publishConfig that override the corresponding package.json fields */
const PUBLISH_CONFIG_OVERRIDES = [
  "main", "module", "exports", "types", "typings", "browser", "bin",
] as const;

/**
 * Apply publishConfig field overrides to a package.json object.
 * Shallow-merges overridable fields and strips publishConfig from the result.
 * Always returns a new object when publishConfig is present (npm strips it at pack time).
 */
function applyPublishConfig(pkg: PackageJson): PackageJson {
  if (!pkg.publishConfig) return pkg;

  const result = { ...pkg };

  for (const field of PUBLISH_CONFIG_OVERRIDES) {
    if (field in pkg.publishConfig) {
      (result as Record<string, unknown>)[field] = pkg.publishConfig[field];
    }
  }

  delete result.publishConfig;
  return result;
}

/**
 * Rewrite workspace:* and catalog:* protocol versions to actual versions.
 * Only modifies dependencies/devDependencies/peerDependencies.
 * Returns a new object if changes were made, the same object if not.
 */
function rewriteProtocolVersions(pkg: PackageJson): PackageJson {
  let changed = false;
  const result = { ...pkg };
  let catalogs: Catalogs | null = null;
  let catalogsLoaded = false;

  for (const depField of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const) {
    const deps = pkg[depField];
    if (!deps) continue;

    let fieldChanged = false;
    const newDeps = { ...deps };
    for (const [name, version] of Object.entries(deps)) {
      if (version.startsWith("workspace:")) {
        const resolved = resolveWorkspaceSpecifier(name, version);
        if (!resolved) continue;
        newDeps[name] = resolved;
        fieldChanged = true;
        changed = true;
      } else if (version.startsWith("catalog:")) {
        // Lazy-load catalogs only when needed
        if (!catalogsLoaded) {
          catalogs = loadCatalogsFromCache();
          catalogsLoaded = true;
        }
        if (catalogs) {
          const resolved = resolveCatalogVersion(version, name, catalogs);
          if (resolved) {
            newDeps[name] = resolved;
            fieldChanged = true;
            changed = true;
          } else {
            consola.warn(`catalog: specifier for "${name}" could not be resolved — published package.json will contain "${version}" which may cause install failures`);
          }
        } else {
          verbose(`[publish] No pnpm-workspace.yaml found, cannot resolve catalog: for "${name}"`);
        }
      }
    }
    if (fieldChanged) {
      (result as Record<string, unknown>)[depField] = newDeps;
    }
  }

  return changed ? result : pkg;
}

function resolveWorkspaceSpecifier(
  depName: string,
  specifier: string
): string | null {
  const raw = specifier.slice("workspace:".length);
  const alias = parseWorkspaceAlias(raw);
  const targetName = alias?.name ?? depName;
  const versionPart = alias?.range ?? raw;

  // workspace:* / workspace:^ / workspace:~ use the workspace package's version.
  if (versionPart === "*" || versionPart === "^" || versionPart === "~") {
    const depVersion = _cachedWorkspaceVersions?.versions.get(targetName);
    if (!depVersion) {
      consola.warn(
        `workspace: specifier for "${targetName}" could not be resolved — published package.json will contain "${specifier}" which may cause install failures`
      );
      return null;
    }

    const resolved = versionPart === "*" ? depVersion : versionPart + depVersion;
    return alias && targetName !== depName
      ? `npm:${targetName}@${resolved}`
      : resolved;
  }

  // workspace:1.0.0 -> 1.0.0; workspace:foo@1.0.0 -> npm:foo@1.0.0
  return alias && targetName !== depName
    ? `npm:${targetName}@${versionPart}`
    : versionPart;
}

function parseWorkspaceAlias(
  specifierBody: string
): { name: string; range: string } | null {
  const atIndex = specifierBody.lastIndexOf("@");
  if (atIndex <= 0) return null;

  const name = specifierBody.slice(0, atIndex);
  const range = specifierBody.slice(atIndex + 1);
  if (!name || !range) return null;
  return { name, range };
}

/**
 * Resolve a catalog: specifier to the actual version string.
 * - `catalog:` or `catalog:default` → default catalog
 * - `catalog:<name>` → named catalog
 */
function resolveCatalogVersion(
  specifier: string,
  depName: string,
  catalogs: Catalogs
): string | null {
  const catalogRef = specifier.slice("catalog:".length);

  if (catalogRef === "" || catalogRef === "default") {
    return catalogs.default[depName] ?? null;
  }

  return catalogs.named[catalogRef]?.[depName] ?? null;
}

// Cached workspace root lookup shared by preloadWorkspaceVersions and preloadCatalogs.
let _cachedWorkspaceRoot: { dir: string; root: string | null } | null = null;

async function getWorkspaceRoot(packageDir: string): Promise<string | null> {
  if (_cachedWorkspaceRoot?.dir === packageDir) return _cachedWorkspaceRoot.root;
  const { findWorkspacePackageRoot } = await import("../utils/workspace.js");
  const root = await findWorkspacePackageRoot(packageDir);
  _cachedWorkspaceRoot = { dir: packageDir, root };
  return root;
}

// Cached workspace package versions to resolve workspace:* to the dependency's version.
let _cachedWorkspaceVersions: { root: string; versions: Map<string, string> } | null = null;

/**
 * Pre-load workspace package versions so workspace:* resolves to the
 * dependency's own version rather than the publisher's version.
 */
async function preloadWorkspaceVersions(
  pkg: PackageJson,
  packageDir: string
): Promise<void> {
  // Check if any dep uses workspace: protocol
  const hasWorkspace = ([
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const).some((field) => {
    const deps = pkg[field];
    return deps && Object.values(deps).some((v) => v.startsWith("workspace:"));
  });
  if (!hasWorkspace) return;

  const root = await getWorkspaceRoot(packageDir);
  if (!root) {
    _cachedWorkspaceVersions = null;
    return;
  }

  const { findWorkspacePackages } = await import("../utils/workspace.js");
  const pkgDirs = await findWorkspacePackages(root);
  const versions = new Map<string, string>();

  await Promise.all(
    pkgDirs.map(async (dir) => {
      try {
        const depPkg = asPackageJson(await readJsonObject(join(dir, "package.json")));
        if (depPkg?.name && depPkg.version) {
          versions.set(depPkg.name, depPkg.version);
        }
      } catch {
        // skip unreadable packages
      }
    })
  );

  _cachedWorkspaceVersions = { root, versions };
}

// Cached catalogs per workspace root to avoid re-parsing.
// mtimeMs tracks the workspace config file so changes during watch mode invalidate the cache.
let _cachedCatalogs: { root: string; mtimeMs: number; catalogs: Catalogs } | null = null;

/**
 * Return pre-loaded catalogs from the module-level cache.
 * Must be called after preloadCatalogs() has populated _cachedCatalogs.
 */
function loadCatalogsFromCache(): Catalogs | null {
  return _cachedCatalogs?.catalogs ?? null;
}

/**
 * Pre-load catalog definitions from pnpm-workspace.yaml if any deps use catalog: protocol.
 */
async function preloadCatalogs(
  pkg: PackageJson,
  packageDir: string
): Promise<void> {
  // Check if any dep uses catalog: protocol
  const hasCatalog = (["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const).some(
    (field) => {
      const deps = pkg[field];
      return deps && Object.values(deps).some((v) => v.startsWith("catalog:"));
    }
  );
  if (!hasCatalog) return;

  const root = await getWorkspaceRoot(packageDir);
  if (!root) {
    _cachedCatalogs = null;
    return;
  }

  // Invalidate cache if workspace root changed or config file was modified
  const workspaceFile = join(root, "pnpm-workspace.yaml");
  const mtimeMs = (await stat(workspaceFile).catch(() => null))?.mtimeMs ?? 0;
  if (_cachedCatalogs?.root === root && _cachedCatalogs.mtimeMs === mtimeMs) return;

  const { parseCatalogs } = await import("../utils/workspace.js");
  const catalogs = await parseCatalogs(root);
  _cachedCatalogs = { root, mtimeMs, catalogs };
}
