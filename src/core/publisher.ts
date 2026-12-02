import { readFile, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, delimiter, isAbsolute, join, relative, dirname, resolve } from "node:path";
import { killProcessTree, spawnShell } from "../utils/shell.js";
import { platform } from "node:os";
import { consola } from "../utils/console.js";
import pLimit from "../utils/concurrency.js";
import { availableParallelism } from "node:os";
import type { PackageJson, KnarrMeta } from "../types.js";
import { getKnarrHome, getStoreEntryPath, getStoreMetaPath } from "../utils/paths.js";
import { resolvePackFiles } from "../utils/pack-list.js";
import { computeContentHash } from "../utils/hash.js";
import { copyWithCoW, ensureDir, ensurePrivateDir, removeDir, exists, atomicWriteFile } from "../utils/fs.js";
import { resolveHistoryLimit, swapStoreEntry, withStoreEntryLock } from "./history.js";
import { getStoreEntry, publishTempDir, publishTempDirStartedAt } from "./store.js";
import { withFileLock } from "../utils/lockfile.js";
import type { Catalogs } from "../utils/workspace.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { recordMutation } from "../utils/dry-run.js";
import { validatePackageIdentity } from "../utils/validators.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { asPackageJson, parseJsonObject, readJsonObject, stringRecordField } from "../utils/json.js";
import { loadKnarrConfig } from "../utils/config.js";
import { enforcePreflight } from "../utils/preflight.js";
import { PrivatePackageError } from "../utils/user-error.js";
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
  resolveHistoryLimit(options.historyLimit);
  const sourceDir = await realpath(packageDir).catch(() => resolve(packageDir));
  const sourceKey = createHash("sha256").update(sourceDir).digest("hex").slice(0, 16);
  return withFileLock(
    join(getKnarrHome(), "locks", `source-${sourceKey}`),
    () => publishLocked(resolve(packageDir), options),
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
    const buildSkipped = isDryRun() && hasBuildHook(pkg, options);
    if (options.preflight && !buildSkipped) await enforcePreflight(packageDir, options.preflight);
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

function hasBuildHook(pkg: PackageJson, options: PublishOptions): boolean {
  return Boolean(pkg.scripts?.["preknarr"] || (options.runScripts !== false && pkg.scripts?.["prepack"]));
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
    throw new PrivatePackageError(filePkg.name);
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
  const protocolSources = await loadProtocolSources(filePkg, packageDir);

  // 5. Compute the content hash from the exact package.json that will land in
  // the store, including workspace/catalog rewrites and publishConfig overrides.
  let processedPkg = rewriteProtocolVersions(filePkg, protocolSources);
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
  if (publishTempDirStartedAt(basename(storeEntryDir)) !== null) {
    throw new Error(`Cannot publish version ${filePkg.version}: it ends like a temporary directory of the Knarr store`);
  }
  const upToDate = async (): Promise<PublishResult | null> => {
    if (options.force) return null;
    const meta = (await getStoreEntry(filePkg.name, filePkg.version))?.meta;
    if (meta?.contentHash !== contentHash) return null;
    if (!isDryRun()) {
      await atomicWriteFile(
        getStoreMetaPath(filePkg.name, filePkg.version),
        JSON.stringify({ ...meta, activatedAt: new Date().toISOString() } satisfies KnarrMeta, null, 2)
      );
    }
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

  return withStoreEntryLock(
    filePkg.name,
    filePkg.version,
    async () => {
      const unchanged = await upToDate();
      if (unchanged) return unchanged;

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

        const copies = await Promise.allSettled(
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
        const failed = copies.find((copy) => copy.status === "rejected");
        if (failed) throw failed.reason;

        // If the manifest was generated or rewritten, ensure it lands in the store
        // even when the file list did not include package.json.
        if (contentOverrides.has("package.json")) {
          await atomicWriteFile(
            join(tmpPackageDir, "package.json"),
            JSON.stringify(processedPkg, null, 2)
          );
        }

        // Write metadata to temp dir
        const now = new Date().toISOString();
        const meta: KnarrMeta = {
          schemaVersion: 1,
          contentHash,
          publishedAt: now,
          activatedAt: now,
          sourcePath: packageDir,
          buildId,
        };
        await atomicWriteFile(
          join(tmpDir, ".knarr-meta.json"),
          JSON.stringify(meta, null, 2)
        );

        const historyLimit = options.historyLimit ?? (await loadKnarrConfig(packageDir)).historyLimit;
        await swapStoreEntry(filePkg.name, filePkg.version, { dir: tmpDir, buildId }, historyLimit);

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
    }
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

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

interface WorkspaceMember {
  name: string;
  version: string;
}

interface ProtocolSources {
  members: Map<string, WorkspaceMember>;
  membersByPath: Map<string, WorkspaceMember>;
  catalogs: Catalogs | null;
}

/**
 * Rewrite workspace:* and catalog:* protocol versions to actual versions.
 * Returns a new object if changes were made, the same object if not.
 */
function rewriteProtocolVersions(pkg: PackageJson, sources: ProtocolSources): PackageJson {
  let changed = false;
  const result = { ...pkg };

  for (const depField of DEPENDENCY_FIELDS) {
    const newDeps = { ...pkg[depField] };
    for (const [name, version] of Object.entries(stringRecordField({ ...pkg }, depField))) {
      if (!version.startsWith("workspace:") && !version.startsWith("catalog:")) continue;
      const resolved = version.startsWith("workspace:")
        ? resolveWorkspaceSpecifier(name, version, sources)
        : resolveCatalogVersion(version, name, sources.catalogs);
      if (!resolved) {
        consola.warn(
          `${version.slice(0, version.indexOf(":") + 1)} specifier for "${name}" could not be resolved. The published package.json will contain "${version}", which may cause install failures.`
        );
        continue;
      }
      newDeps[name] = resolved;
      result[depField] = newDeps;
      changed = true;
    }
  }

  return changed ? result : pkg;
}

function resolveWorkspaceSpecifier(
  depName: string,
  specifier: string,
  { members, membersByPath }: ProtocolSources
): string | null {
  const body = specifier.slice("workspace:".length);
  const published = (name: string, range: string) => (name === depName ? range : `npm:${name}@${range}`);

  if (isWorkspacePath(body)) {
    const member = membersByPath.get(body);
    return member ? published(member.name, member.version) : null;
  }

  const { name, range } = parseWorkspaceAlias(body) ?? { name: depName, range: body };
  if (range !== "*" && range !== "^" && range !== "~") return published(name, range);
  const version = members.get(name)?.version;
  return version ? published(name, range === "*" ? version : range + version) : null;
}

function isWorkspacePath(body: string): boolean {
  return body.startsWith(".") || isAbsolute(body);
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
  catalogs: Catalogs | null
): string | null {
  if (!catalogs) return null;
  const catalogRef = specifier.slice("catalog:".length);

  if (catalogRef === "" || catalogRef === "default") {
    return catalogs.default[depName] ?? null;
  }

  return catalogs.named[catalogRef]?.[depName] ?? null;
}

async function loadProtocolSources(pkg: PackageJson, packageDir: string): Promise<ProtocolSources> {
  const specifiers = DEPENDENCY_FIELDS.flatMap((field) => Object.values(stringRecordField({ ...pkg }, field)));
  const workspaceSpecifiers = specifiers.filter((version) => version.startsWith("workspace:"));
  const usesCatalog = specifiers.some((version) => version.startsWith("catalog:"));
  const sources: ProtocolSources = { members: new Map(), membersByPath: new Map(), catalogs: null };
  if (workspaceSpecifiers.length === 0 && !usesCatalog) return sources;

  const { findWorkspacePackageRoot, findWorkspacePackages, parseCatalogs } = await import("../utils/workspace.js");
  const root = await findWorkspacePackageRoot(packageDir);
  if (root && usesCatalog) sources.catalogs = await parseCatalogs(root);
  if (root && workspaceSpecifiers.length > 0) {
    for (const member of await Promise.all((await findWorkspacePackages(root)).map(readWorkspaceMember))) {
      if (member) sources.members.set(member.name, member);
    }
  }
  for (const body of workspaceSpecifiers.map((specifier) => specifier.slice("workspace:".length))) {
    const member = isWorkspacePath(body) ? await readWorkspaceMember(resolve(packageDir, body)) : null;
    if (member) sources.membersByPath.set(body, member);
  }
  return sources;
}

async function readWorkspaceMember(dir: string): Promise<WorkspaceMember | null> {
  const pkg = await readJsonObject(join(dir, "package.json")).then(asPackageJson, () => null);
  return pkg?.name && pkg.version ? { name: pkg.name, version: pkg.version } : null;
}
