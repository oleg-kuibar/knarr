import { spawnShell } from "../utils/shell.js";
import { devLoopHint } from "../utils/hints.js";
import { basename, join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { consola } from "../utils/console.js";
import { findStoreEntry, getStoreEntry } from "../core/store.js";
import { publish, type PublishResult } from "../core/publisher.js";
import { inject, backupExisting, checkMissingDeps, isDeclaredConsumerDependency, refreshBackupFromInstall } from "../core/injector.js";
import { addLink, registerConsumer, readConsumerState, unreliableStateMessage, warnOnRefusedRegistryWrite, withLinkLock } from "../core/tracker.js";
import { exists } from "../utils/fs.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import type { ResolvedPackageManager } from "../utils/package-manager.js";
import { detectBuildCommand } from "../utils/build-detect.js";
import { detectBundler } from "../utils/bundler-detect.js";
import { ensureConsumerInit, ensureRestoreHook } from "../utils/init-helpers.js";
import { addToTranspilePackages } from "../utils/nextjs-config.js";
import { getConsumerStatePath } from "../utils/paths.js";
import { Timer } from "../utils/timer.js";
import { output } from "../utils/output.js";
import { UserError } from "../utils/user-error.js";
import { isDryRun, verbose, isJsonOutput } from "../utils/logger.js";
import { printDryRunReport, recordMutation } from "../utils/dry-run.js";
import { warnVersionMismatch } from "../utils/validators.js";
import {
  validatePackageName as validatePackageNameStrict,
  validatePackageVersion,
} from "../utils/validators.js";
import type { ConfigEdit, LinkEntry, UnreliableStateReason } from "../types.js";
import { parseJson } from "../utils/json.js";
import { preflightMode } from "../utils/preflight.js";

type InjectCounts = Pick<AddPackageResult, "copied" | "skipped" | "binLinkCount">;

interface AddPackageOptions {
  packageArg: string;
  from?: string;
  build?: string;
  skipBuild?: boolean;
  check?: boolean;
  yes?: boolean;
  timer?: Timer;
  emitOutput?: boolean;
}

export interface AddPackageResult {
  package: string;
  version: string;
  copied: number;
  skipped: number;
  binLinkCount: number;
  elapsed: number;
  buildCmd: string | null;
  buildRan: boolean;
  buildSkipped: boolean;
  nextSteps: string[];
}

export async function addPackageToConsumer(options: AddPackageOptions): Promise<AddPackageResult> {
  const timer = options.timer ?? new Timer();
  const consumerPath = resolve(".");
  const { name: packageName, version: pinnedVersion } = parsePackageArg(options.packageArg);
  let sourcePath: string | undefined;
  let buildCmd: string | null = null;
  let buildRan = false;
  let buildSkipped = false;
  let published: PublishResult | undefined;

  function finish(version: string, linked: InjectCounts, nextSteps: string[]): AddPackageResult {
    consola.info(`Done in ${timer.elapsed()}`);
    const addResult: AddPackageResult = {
      package: packageName,
      version,
      ...linked,
      elapsed: timer.elapsedMs(),
      buildCmd,
      buildRan,
      buildSkipped,
      nextSteps,
    };
    if (options.emitOutput !== false) {
      output(addResult);
    }
    if (isDryRun()) printDryRunReport();
    return addResult;
  }

  validatePackageNameArg(packageName, options.packageArg);
  if (pinnedVersion) {
    try {
      validatePackageVersion(pinnedVersion);
    } catch {
      throw new UserError(`Invalid package version "${pinnedVersion}" in "${options.packageArg}".`);
    }
  }

  const projectPackageManager = await inspectProjectPackageManager(consumerPath);
  const resolvedPackageManager = projectPackageManager.resolve();
  const pm = resolvedPackageManager.packageManager;
  if (!resolvedPackageManager.nodeModulesCompatible) {
    throw new UserError(resolvedPackageManager.incompatibilityReason);
  }

  const stateRead = await readConsumerState(consumerPath);
  if (!stateRead.reliable) throw refuseUnreliableState(consumerPath, stateRead.reason);

  if (options.from) {
    const fromPath = resolve(options.from);
    sourcePath = fromPath;
    const buildResult = await maybeBuildSource(fromPath, {
      build: options.build,
      skipBuild: options.skipBuild,
      yes: options.yes ?? false,
    });
    buildCmd = buildResult.buildCmd;
    buildRan = buildResult.ran;
    buildSkipped = buildResult.skipped;
    consola.info(`Publishing from ${fromPath}...`);
    published = await publish(fromPath, {
      preflight: preflightMode(options.check !== false, false),
    });
  }

  const linkVersion = pinnedVersion ?? (published?.name === packageName ? published.version : undefined);
  const entry = linkVersion
    ? await getStoreEntry(packageName, linkVersion)
    : await findStoreEntry(packageName);
  const previewable =
    published?.name === packageName && (!pinnedVersion || published.version === pinnedVersion);
  if (!entry && published && previewable && isDryRun()) {
    consola.info(
      `[dry-run] Would link ${published.name}@${published.version} -> node_modules/${packageName} (consumer changes are not listed until the package is in the store)`
    );
    return finish(published.version, { copied: 0, skipped: 0, binLinkCount: 0 }, []);
  }
  if (!entry) {
    const versionHint = pinnedVersion ? `@${pinnedVersion}` : "";
    throw new UserError(`Package "${packageName}${versionHint}" not found in store.`);
  }

  const needsInit = !(await exists(getConsumerStatePath(consumerPath)));
  if (needsInit) {
    await ensureConsumerInit(consumerPath, pm);
    consola.success("Auto-initialized knarr (consumer mode)");
  }
  consola.info(`Detected package manager: ${pm}`);

  const result = await withLinkLock(consumerPath, packageName, async (locked) => {
    if (!locked.reliable) throw refuseUnreliableState(consumerPath, locked.reason);
    const existingLink = locked.state.links[packageName] ?? null;
    if (existingLink) {
      if (existingLink.version === entry.version) {
        consola.info(`Updating ${packageName}@${entry.version} (already linked)`);
      } else {
        consola.info(`Updating ${packageName}: ${existingLink.version} -> ${entry.version}`);
      }
    }

    const hasBackup = existingLink
      ? (await refreshBackupFromInstall(consumerPath, entry, pm, existingLink)) ||
        existingLink.backupExists
      : await backupExisting(consumerPath, packageName, pm);
    if (!existingLink && hasBackup) {
      consola.info(`Backed up existing ${packageName} installation`);
    }

    await warnVersionMismatch(consumerPath, packageName, entry.version);
    const madeEdits = await configureBundler(consumerPath, packageName, resolvedPackageManager);
    const predatesConfigEdits = existingLink !== null && existingLink.configEdits === undefined;
    const configEdits =
      predatesConfigEdits && madeEdits.length === 0
        ? undefined
        : [...new Set([...(existingLink?.configEdits ?? []), ...madeEdits])];
    await handleMissingDeps(
      entry,
      consumerPath,
      resolvedPackageManager,
      options.yes ?? false
    );

    const result = await inject(entry, consumerPath, pm);
    consola.success(
      `Linked ${packageName}@${entry.version} -> node_modules/${packageName} (${result.copied} files copied, ${result.skipped} unchanged)`
    );

    if (result.binLinkCount > 0) {
      consola.info(`Created ${result.binLinkCount} bin link(s)`);
    }

    const linkEntry: LinkEntry = {
      version: entry.version,
      contentHash: entry.meta.contentHash,
      linkedAt: new Date().toISOString(),
      sourcePath: entry.meta.sourcePath,
      backupExists: hasBackup,
      packageManager: pm,
      buildId: entry.meta.buildId ?? "",
      marked: true,
      configEdits,
    };
    await addLink(consumerPath, packageName, linkEntry);
    return result;
  });
  await registerConsumer(packageName, consumerPath).catch(warnOnRefusedRegistryWrite);
  // Keep installs from silently dropping the link (refreshes the recorded CLI path).
  await ensureRestoreHook(consumerPath);
  await warnIfUndeclared(consumerPath, packageName);

  const nextSteps = sourcePath
    ? [`cd ${sourcePath} && knarr dev`]
    : [];
  if (sourcePath) {
    consola.info(`Next: ${devLoopHint(sourcePath, process.cwd(), await workspaceRootFor(sourcePath))}`);
  }

  const { copied, skipped, binLinkCount } = result;
  return finish(entry.version, { copied, skipped, binLinkCount }, nextSteps);
}

function refuseUnreliableState(consumerPath: string, reason: UnreliableStateReason): UserError {
  return new UserError(
    `${unreliableStateMessage(consumerPath, reason)} ` +
      `Refusing to link, which would overwrite backups and config Knarr cannot see.`
  );
}

export async function readPackageNameFromSource(sourcePath: string): Promise<string> {
  const resolved = resolve(sourcePath);
  if (!(await exists(resolved))) {
    throw new UserError(`Source path not found: ${resolved}`);
  }

  const pkgPath = join(resolved, "package.json");
  if (!(await exists(pkgPath))) {
    throw new UserError(`No package.json found at ${pkgPath}. Pass a package directory to 'knarr use'.`);
  }

  let pkg: unknown;
  try {
    pkg = parseJson(await readFile(pkgPath, "utf-8"));
  } catch (err) {
    throw new UserError(
      `Could not read package.json at ${pkgPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!pkg || typeof pkg !== "object" || typeof (pkg as { name?: unknown }).name !== "string") {
    throw new UserError(`package.json at ${pkgPath} must include a package name for 'knarr use'.`);
  }

  const name = (pkg as { name: string }).name.trim();
  validatePackageNameArg(name, name);
  return name;
}

export function parsePackageArg(arg: string): { name: string; version: string | null } {
  if (arg.startsWith("@")) {
    const slashIdx = arg.indexOf("/");
    if (slashIdx > 0) {
      const afterScope = arg.indexOf("@", slashIdx);
      if (afterScope > slashIdx) {
        return { name: arg.slice(0, afterScope), version: arg.slice(afterScope + 1) };
      }
    }
    return { name: arg, version: null };
  }

  const atIdx = arg.lastIndexOf("@");
  if (atIdx > 0) {
    return { name: arg.slice(0, atIdx), version: arg.slice(atIdx + 1) };
  }
  return { name: arg, version: null };
}

function validatePackageNameArg(packageName: string, original: string): void {
  try {
    validatePackageNameStrict(packageName);
  } catch {
    throw new UserError(
      `Invalid package name "${original}". Use format: package-name or @scope/package-name.`
    );
  }
}

async function maybeBuildSource(
  sourcePath: string,
  options: { build?: string; skipBuild?: boolean; yes: boolean }
): Promise<{ buildCmd: string | null; ran: boolean; skipped: boolean }> {
  if (options.skipBuild) {
    if (options.build) {
      consola.warn("--skip-build was provided; ignoring --build");
    }
    return { buildCmd: null, ran: false, skipped: true };
  }

  let buildCmd = options.build;
  const explicit = !!buildCmd;
  if (!buildCmd) {
    const sourcePm = (
      await inspectProjectPackageManager(sourcePath)
    ).resolve().packageManager;
    buildCmd = (await detectBuildCommand(sourcePath, sourcePm)) ?? undefined;
  }

  if (!buildCmd) {
    return { buildCmd: null, ran: false, skipped: false };
  }

  if (!explicit && !options.yes && !isJsonOutput()) {
    const confirmed = await consola.prompt(
      `Run detected build command before publishing? (${buildCmd})`,
      { type: "confirm", initial: true }
    );
    if (!confirmed || typeof confirmed === "symbol") {
      consola.info("Skipping build before publish");
      return { buildCmd, ran: false, skipped: true };
    }
  }

  consola.info(
    isDryRun()
      ? `[dry-run] Would run build command: ${buildCmd}`
      : `Running build command: ${buildCmd}`
  );
  const ok = await runShellCommand(buildCmd, sourcePath);
  if (!ok) {
    throw new UserError(`Build command failed: ${buildCmd}`, await buildFailureHints(sourcePath));
  }

  return { buildCmd, ran: true, skipped: false };
}

/**
 * The workspace root when sourcePath is one of its member packages, else null.
 * A pnpm-workspace.yaml found by walking up does not count unless it lists the package.
 */
async function workspaceRootFor(sourcePath: string): Promise<string | null> {
  const { findWorkspacePackageRoot, findWorkspacePackages } = await import("../utils/workspace.js");
  const root = await findWorkspacePackageRoot(sourcePath);
  if (!root) return null;
  const members = await findWorkspacePackages(root);
  const target = resolve(sourcePath);
  return members.some((dir) => resolve(dir) === target) ? root : null;
}

async function buildFailureHints(sourcePath: string): Promise<string[]> {
  const hints: string[] = [];
  if (!(await exists(join(sourcePath, "node_modules")))) {
    const pm = (await inspectProjectPackageManager(sourcePath)).resolve().packageManager;
    hints.push(`${sourcePath} has no node_modules. Run \`${pm} install\` there, then retry.`);
  }
  hints.push("if the package is already built, re-run with --skip-build.");
  return hints;
}

async function handleMissingDeps(
  entry: NonNullable<Awaited<ReturnType<typeof findStoreEntry>>>,
  consumerPath: string,
  packageManager: ResolvedPackageManager,
  yes: boolean,
): Promise<void> {
  const pm = packageManager.packageManager;
  const missing = await checkMissingDeps(entry, consumerPath, pm);
  if (missing.length === 0) return;

  if (isJsonOutput()) {
    verbose(`[add] Missing transitive deps (json mode): ${missing.join(", ")}`);
    return;
  }

  if (yes) {
    const cmd = packageManager.installCommand(missing);
    const display = packageManager.formatCommand(cmd);
    consola.info(
      isDryRun()
        ? `[dry-run] Would install missing dependencies: ${missing.join(", ")}`
        : `Installing missing dependencies: ${missing.join(", ")}`
    );
    const ok = await packageManager.run(cmd);
    if (ok && !isDryRun()) {
      consola.success("Installed missing dependencies");
    } else if (!ok) {
      consola.warn(`Install failed. Run manually: ${display}`);
    }
    return;
  }

  const confirm = await consola.prompt(
    `Install ${missing.length} missing dependencies? (${missing.join(", ")})`,
    { type: "confirm", initial: true },
  );
  if (confirm) {
    const cmd = packageManager.installCommand(missing);
    const display = packageManager.formatCommand(cmd);
    const ok = await packageManager.run(cmd);
    if (ok && !isDryRun()) {
      consola.success("Installed missing dependencies");
    } else if (!ok) {
      consola.warn(`Install failed. Run manually: ${display}`);
    }
  } else {
    const command = packageManager.installCommand(missing);
    consola.warn(
      `Missing transitive dependencies: ${missing.join(", ")}\n` +
        `  Run: ${packageManager.formatCommand(command)}`,
    );
  }
}

async function configureBundler(
  consumerPath: string,
  packageName: string,
  packageManager: ResolvedPackageManager,
): Promise<ConfigEdit[]> {
  const edits: ConfigEdit[] = [];
  const bundler = await detectBundler(consumerPath);
  if (bundler.type === "next" && bundler.configFile) {
    const configResult = await addToTranspilePackages(
      bundler.configFile,
      packageName
    );
    if (configResult.modified) {
      edits.push("transpilePackages");
      consola.success(
        `Added ${packageName} to transpilePackages in ${basename(bundler.configFile)}`
      );
    } else if (configResult.error) {
      consola.info(
        `Add to next.config manually: transpilePackages: ['${packageName}']`
      );
    }
  } else if (bundler.type === "vite" && bundler.configFile) {
    const { addKnarrVitePlugin } = await import("../utils/vite-config.js");
    const viteResult = await addKnarrVitePlugin(bundler.configFile);
    if (viteResult.modified) {
      consola.success(`Added knarr plugin to ${basename(bundler.configFile)}`);
      const installCmd = packageManager.installCommand(["knarr"], {
        dev: true,
      });
      const installDisplay = packageManager.formatCommand(installCmd);
      consola.info(
        isDryRun()
          ? "[dry-run] Would install knarr as devDependency"
          : "Installing knarr as devDependency..."
      );
      const ok = await packageManager.run(installCmd);
      if (ok && !isDryRun()) {
        consola.success("Installed knarr");
      } else if (!ok) {
        consola.warn(`Install failed. Run manually: ${installDisplay}`);
      }
    } else if (viteResult.error) {
      consola.info(
        `Add manually:\n  import knarr from "knarr/vite"\n  plugins: [knarr()]`
      );
    }
  }

  const { findTailwindCss, addTailwindSource } = await import("../utils/tailwind-source.js");
  const tailwindCss = await findTailwindCss(consumerPath);
  if (tailwindCss) {
    const twResult = await addTailwindSource(tailwindCss, packageName, consumerPath);
    if (twResult.modified) {
      edits.push("tailwindSource");
      consola.success(`Added @source for ${packageName} to ${basename(tailwindCss)}`);
    } else if (twResult.error) {
      consola.info(`Add to your CSS manually: @source "../node_modules/${packageName}";`);
    }
  }

  return edits;
}

function runShellCommand(cmd: string, cwd: string): Promise<boolean> {
  if (isDryRun()) {
    recordMutation({ type: "command-skip", path: cwd, detail: cmd });
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    const child = spawnShell(cmd, {
      cwd,
      stdio: "inherit",
    });

    child.on("close", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
}

export async function warnIfUndeclared(consumerPath: string, packageName: string): Promise<void> {
  if (await isDeclaredConsumerDependency(consumerPath, packageName)) return;
  // Plain installs re-apply links via postinstall, but `npm install <pkg>`
  // skips the root postinstall and prunes undeclared packages.
  consola.info(
    `${packageName} isn't in package.json, so adding or removing other packages can prune it. ` +
      "Run `knarr restore` afterwards, or add it to dependencies."
  );
}
