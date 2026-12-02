import { spawnShell } from "../utils/shell.js";
import { devLoopHint } from "../utils/hints.js";
import { basename, join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { consola } from "../utils/console.js";
import { installKnarrDevDependency } from "../utils/knarr-install.js";
import { findStoreEntry, getStoreEntry } from "../core/store.js";
import { publish, type PublishResult } from "../core/publisher.js";
import { inject, backupExisting, findMissingDependencies, isDeclaredConsumerDependency, refreshBackupFromInstall } from "../core/injector.js";
import { restoreLinks } from "../core/restore-links.js";
import { addLink, registerConsumer, readConsumerState, unreliableStateMessage, warnOnRefusedRegistryWrite, withLinkLock } from "../core/tracker.js";
import { exists } from "../utils/fs.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { denoIgnoresNodeModules } from "../utils/pm-detect.js";
import type { ProjectPackageManager, ResolvedPackageManager } from "../utils/package-manager.js";
import { detectBuildCommand } from "../utils/build-detect.js";
import { detectBundler, manualPluginSetup } from "../utils/bundler-detect.js";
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
  isRegistryRange,
  validatePackageName as validatePackageNameStrict,
  validatePackageVersion,
} from "../utils/validators.js";
import type { ConfigEdit, LinkEntry, StoreEntry, UnreliableStateReason } from "../types.js";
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
  missingDependencies: MissingDependencyResult[];
}

export interface MissingDependencyResult {
  name: string;
  range: string;
  status: "installed" | "failed" | "skipped" | "local" | "manual";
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
  let missingDependencies: MissingDependencyResult[] = [];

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
      missingDependencies,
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
  const detectedPackageManager = projectPackageManager.resolve();
  const pm = detectedPackageManager.packageManager;
  if (!detectedPackageManager.nodeModulesCompatible) {
    throw new UserError(detectedPackageManager.incompatibilityReason);
  }
  const denoProblem = await denoIgnoresNodeModules(consumerPath);
  if (denoProblem) {
    consola.warn(
      `Deno won't see linked packages: ${denoProblem}, so it resolves npm packages from its own cache. Set "nodeModulesDir": "manual" and run deno install.`
    );
  }
  let installRan = false;
  const resolvedPackageManager: ResolvedPackageManager = {
    ...detectedPackageManager,
    run(command) {
      installRan = true;
      return detectedPackageManager.run(command);
    },
  };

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
      preflight: isDryRun() && buildRan ? undefined : preflightMode(options.check !== false, false),
    });
  }

  const linkVersion = pinnedVersion ?? (published?.name === packageName ? published.version : undefined);
  const entry = linkVersion
    ? await getStoreEntry(packageName, linkVersion)
    : await findStoreEntry(packageName);
  const previewable =
    published?.name === packageName && (!pinnedVersion || published.version === pinnedVersion);
  if (published && previewable && isDryRun() && (!entry || !published.unchanged)) {
    consola.info(
      `[dry-run] Would link ${published.name}@${published.version} -> node_modules/${packageName} (consumer changes are not listed until this build is in the store)`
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

  missingDependencies = await handleMissingDeps(entry, consumerPath, resolvedPackageManager, options.yes ?? false);

  const { result, manualSteps } = await withLinkLock(consumerPath, packageName, async (locked) => {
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
      : await backupExisting(consumerPath, packageName, pm, entry.version);
    if (!existingLink && hasBackup) {
      consola.info(`Backed up existing ${packageName} installation`);
    }

    await warnVersionMismatch(consumerPath, packageName, entry.version);
    const { edits: madeEdits, manualSteps } = await configureBundler(consumerPath, packageName, resolvedPackageManager);
    const predatesConfigEdits = existingLink !== null && existingLink.configEdits === undefined;
    const configEdits =
      predatesConfigEdits && madeEdits.length === 0
        ? undefined
        : [...new Set([...(existingLink?.configEdits ?? []), ...madeEdits])];

    const result = await inject(entry, consumerPath, pm);
    consola.success(
      `Linked ${packageName}@${entry.version} -> node_modules/${packageName} (${result.copied} files copied, ${result.skipped} unchanged)`
    );

    if (result.binLinkCount > 0) {
      consola.info(`Created ${result.binLinkCount} bin link(s)`);
    }

    const linkEntry: LinkEntry = {
      version: entry.version,
      contentHash: result.entry.meta.contentHash,
      linkedAt: new Date().toISOString(),
      sourcePath: result.entry.meta.sourcePath,
      backupExists: hasBackup,
      packageManager: pm,
      buildId: result.entry.meta.buildId ?? "",
      marked: true,
      configEdits,
    };
    await registerConsumer(packageName, consumerPath).catch(warnOnRefusedRegistryWrite);
    await addLink(consumerPath, packageName, linkEntry);
    return { result, manualSteps };
  });
  if (installRan && !isDryRun()) {
    await relinkAfterInstall(consumerPath, projectPackageManager, packageName);
  }
  if (!needsInit) await ensureRestoreHook(consumerPath);
  await warnIfUndeclared(consumerPath, packageName);

  const nextSteps = [...manualSteps];
  if (sourcePath) {
    const devStep = devLoopHint(sourcePath, process.cwd(), await workspaceRootFor(sourcePath));
    consola.info(`Next: ${devStep}`);
    nextSteps.push(devStep);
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
  entry: StoreEntry,
  consumerPath: string,
  packageManager: ResolvedPackageManager,
  yes: boolean,
): Promise<MissingDependencyResult[]> {
  const missing = await findMissingDependencies(entry, consumerPath, packageManager.packageManager);
  if (missing.length === 0) return [];

  const localCommands = await localLinkCommands(entry, missing.map((dep) => dep.name));
  const results: MissingDependencyResult[] = [];
  const installable: { name: string; range: string; spec: string }[] = [];
  for (const dep of missing) {
    const linkCommand = localCommands.get(dep.name);
    if (linkCommand) {
      consola.warn(`${dep.name} is a local package, so Knarr won't fetch it from the registry. Link it: ${linkCommand}`);
      results.push({ ...dep, status: "local" });
    } else if (isInstallable(dep)) {
      installable.push({ ...dep, spec: dep.range.trim() === "" ? dep.name : `${dep.name}@${dep.range}` });
    } else {
      consola.warn(
        `${dep.name} declares ${JSON.stringify(dep.range)}, which is not a registry range Knarr installs. Install it yourself.`
      );
      results.push({ ...dep, status: "manual" });
    }
  }
  if (installable.length === 0) return results;

  const specs = installable.map((dep) => dep.spec);
  const command = packageManager.installCommand(specs);
  const display = packageManager.formatCommand(command);
  const confirmed =
    yes ||
    (!isJsonOutput() &&
      (await consola.prompt(
        `Install ${specs.length} missing dependencies? (${specs.join(", ")})`,
        { type: "confirm", initial: true },
      )) === true);
  const settle = (status: MissingDependencyResult["status"]): MissingDependencyResult[] => [
    ...results,
    ...installable.map(({ name, range }) => ({ name, range, status })),
  ];
  if (!confirmed) {
    consola.warn(`Missing transitive dependencies: ${specs.join(", ")}\n  Run: ${display}`);
    return settle("skipped");
  }

  consola.info(
    isDryRun()
      ? `[dry-run] Would install missing dependencies: ${specs.join(", ")}`
      : `Installing missing dependencies: ${specs.join(", ")}`
  );
  const ok = await packageManager.run(command);
  if (ok && !isDryRun()) {
    consola.success("Installed missing dependencies");
  } else if (!ok) {
    consola.warn(`Install failed. Run manually: ${display}`);
  }
  return settle(ok ? "installed" : "failed");
}

function isInstallable(dep: { name: string; range: string }): boolean {
  try {
    validatePackageNameStrict(dep.name);
  } catch {
    return false;
  }
  return dep.range.trim() === "" || isRegistryRange(dep.range);
}

async function localLinkCommands(entry: StoreEntry, names: string[]): Promise<Map<string, string>> {
  const commands = new Map<string, string>();
  for (const name of names) {
    if (await findStoreEntry(name)) commands.set(name, `knarr add ${name}`);
  }
  const sourcePath = entry.meta.sourcePath;
  if (!sourcePath || !(await workspaceRootFor(sourcePath))) return commands;
  const { buildWorkspaceGraph } = await import("../utils/workspace.js");
  for (const member of (await buildWorkspaceGraph(sourcePath)).packages) {
    if (names.includes(member.name)) commands.set(member.name, `knarr add ${member.name} --from ${member.dir}`);
  }
  return commands;
}

async function relinkAfterInstall(
  consumerPath: string,
  projectPackageManager: ProjectPackageManager,
  packageName: string,
): Promise<void> {
  const current = await readConsumerState(consumerPath);
  if (!current.reliable) {
    consola.warn(`${unreliableStateMessage(consumerPath, current.reason)} If the install removed other links, run \`knarr restore\`.`);
    return;
  }
  const others = Object.keys(current.state.links).filter((name) => name !== packageName);
  if (others.length === 0) return;
  const results = await restoreLinks(consumerPath, projectPackageManager, others);
  const failed = results.filter((r) => !r.success).map((r) => r.packageName);
  if (failed.length > 0) {
    consola.warn(`The install may have removed ${failed.join(", ")}. Run \`knarr restore\` to put them back.`);
  } else {
    verbose(`[add] Re-applied ${others.length} other link(s) after the install`);
  }
}

async function configureBundler(
  consumerPath: string,
  packageName: string,
  packageManager: ResolvedPackageManager,
): Promise<{ edits: ConfigEdit[]; manualSteps: string[] }> {
  const edits: ConfigEdit[] = [];
  const manualSteps: string[] = [];
  const manual = (step: string) => {
    manualSteps.push(step);
    consola.warn(step);
  };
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
      manual(`Add to next.config manually: transpilePackages: ['${packageName}']`);
    }
  } else if (bundler.type === "vite" && bundler.configFile) {
    const { addKnarrVitePlugin } = await import("../utils/vite-config.js");
    const viteResult = await addKnarrVitePlugin(bundler.configFile, () =>
      installKnarrDevDependency(consumerPath, packageManager)
    );
    if (viteResult.modified) {
      consola.success(`Added knarr plugin to ${basename(bundler.configFile)}`);
    } else if (viteResult.error) {
      manual(`Could not edit ${basename(bundler.configFile)} (${viteResult.error}). Add manually: import knarr from "knarr/vite" and plugins: [knarr()]`);
    }
  } else {
    const installCmd = packageManager.installCommand(["knarr"], { dev: true });
    const setup = await manualPluginSetup(bundler, packageManager.formatCommand(installCmd));
    if (setup && !setup.configured) {
      manualSteps.push(setup.instructions);
      consola.info(setup.instructions);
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
      manual(`Add to ${basename(tailwindCss)} manually: @source "../node_modules/${packageName}";`);
    }
  }

  return { edits, manualSteps };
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
