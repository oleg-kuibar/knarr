import { defineCommand } from "citty";
import { dirname, resolve, join } from "node:path";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { consola } from "../utils/console.js";
import { pc } from "../utils/colors.js";
import { exists, atomicWriteFile, isNodeError, isPathInside, removeDir } from "../utils/fs.js";
import { Timer } from "../utils/timer.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { isDryRun, isJsonOutput } from "../utils/logger.js";
import { printDryRunReport, recordMutation } from "../utils/dry-run.js";
import { addPackageToConsumer, readPackageNameFromSource, warnIfUndeclared } from "./add-flow.js";
import { discardBackup, isDeclaredConsumerDependency } from "../core/injector.js";
import { updateConsumerState } from "../core/tracker.js";
import { detectPackageManager } from "../utils/pm-detect.js";
import { UserError } from "../utils/user-error.js";
import { devLoopHint } from "../utils/hints.js";
import { isJsonObject, objectField, parseJsonObject, type JsonObject } from "../utils/json.js";
import { validatePackageName } from "../utils/validators.js";

interface MigrateOptions {
  yes?: boolean;
  from?: string;
  check?: boolean;
}

const REGISTRY_SPEC_RE = /^[A-Za-z0-9^~<>=*|+-][A-Za-z0-9.^~<>=*|+\- ]{0,127}$/;

interface YalcLock {
  packages: string[];
  replaced: Map<string, unknown>;
}

export interface MigrateResult {
  migrated: boolean;
  packages: string[];
  linkedPackages: string[];
  plannedLinks: string[];
  elapsed: number;
}

export default defineCommand({
  meta: {
    name: "migrate",
    description: "Migrate from yalc to Knarr",
  },
  args: {
    from: {
      type: "string",
      description: "Path to a local package source to publish and link after cleanup",
    },
    yes: {
      type: "boolean",
      alias: "y",
      description: "Skip confirmation prompts",
      default: false,
    },
    check: {
      type: "boolean",
      description: "Run pre-flight validation checks before publishing --from",
      negativeDescription: "Skip pre-flight validation checks",
      default: true,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    await runMigrate({
      yes: args.yes,
      from: args.from,
      check: args.check,
    });
  },
});

export async function runMigrate(options: MigrateOptions = {}): Promise<MigrateResult> {
  const timer = new Timer();
  const projectDir = resolve(".");

  consola.info("Checking for yalc usage...\n");

  const yalcDir = join(projectDir, ".yalc");
  const yalcLockPath = join(projectDir, "yalc.lock");
  const pkgPath = join(projectDir, "package.json");

  const hasYalcDir = await exists(yalcDir);
  const hasYalcLock = await exists(yalcLockPath);

  if (!hasYalcDir && !hasYalcLock) {
    consola.info("No yalc usage detected in this project.");
    const result = {
      migrated: false,
      packages: [],
      linkedPackages: [],
      plannedLinks: [],
      elapsed: timer.elapsedMs(),
    };
    output(result);
    return result;
  }

  const { packages, replaced } = await readYalcLock(yalcLockPath, hasYalcLock);
  await readManifest(pkgPath);

  if (!options.yes && !isDryRun()) {
    const confirmed = await consola.prompt(
      "Migrate from yalc to Knarr? This will modify package.json and remove .yalc/ and yalc.lock.",
      { type: "confirm" }
    );
    if (!confirmed || typeof confirmed === "symbol") {
      consola.info("Cancelled");
      const result = {
        migrated: false,
        packages,
        linkedPackages: [],
        plannedLinks: [],
        elapsed: timer.elapsedMs(),
      };
      output(result);
      return result;
    }
  }

  if (packages.length > 0) {
    consola.info(
      `Found ${packages.length} yalc-linked package(s): ${packages.map((p) => pc.cyan(p)).join(", ")}`
    );
  }

  const sources = await resolveMigrationSources(packages, options);
  const linkedPackages: string[] = [];
  const plannedLinks: string[] = [];

  for (const source of sources) {
    const command = `knarr add ${source.packageName} --from ${source.sourcePath}`;
    if (isDryRun()) {
      recordMutation({ type: "command-skip", path: projectDir, detail: command });
      plannedLinks.push(command);
      continue;
    }

    await addPackageToConsumer({
      packageArg: source.packageName,
      from: source.sourcePath,
      yes: options.yes ?? false,
      check: options.check,
      emitOutput: false,
    });
    linkedPackages.push(source.packageName);
  }

  const { deleted: undeclaredByMigrate, restored } = await cleanupPackageJson(pkgPath, replaced);
  await removeYalcLinks(projectDir, yalcDir, new Set([...packages, ...undeclaredByMigrate, ...restored]));
  if (hasYalcDir) {
    await removeDir(yalcDir);
    consola.success("Removed .yalc/ directory");
  }
  await forgetYalcBackups(projectDir, linkedPackages, restored);
  if (hasYalcLock) {
    if (isDryRun()) {
      recordMutation({ type: "remove", path: yalcLockPath });
    } else {
      const { rm } = await import("node:fs/promises");
      await rm(yalcLockPath, { force: true });
    }
    consola.success("Removed yalc.lock");
  }

  for (const packageName of linkedPackages) {
    if (undeclaredByMigrate.has(packageName)) await warnIfUndeclared(projectDir, packageName);
  }

  consola.log("");
  consola.info(`${pc.bold("Migration complete!")} Next steps:\n`);
  if (sources.length === 0 || plannedLinks.length > 0) {
    const followUps = packages.length > 0 ? packages : ["<package>"];
    const steps = [
      ...(restored.size > 0 ? [`${await detectPackageManager(projectDir)} install`] : []),
      "knarr init",
      ...followUps.map(
        (pkg) =>
          plannedLinks.find((planned) => planned.includes(` ${pkg} `)) ??
          `knarr add ${pkg} --from <path-to-${pkg}>`
      ),
    ];
    steps.forEach((step, index) => consola.log(`  ${index + 1}. ${pc.cyan(step)}`));
  } else {
    consola.log(`  1. ${pc.cyan("knarr doctor --fix")}`);
    for (const source of sources) {
      consola.log(`  2. ${pc.cyan(devLoopHint(source.sourcePath))}`);
    }
  }
  consola.log(`\n  Run ${pc.cyan("knarr doctor")} to verify your setup.\n`);

  consola.info(`Migrated in ${timer.elapsed()}`);
  const result = {
    migrated: true,
    packages,
    linkedPackages,
    plannedLinks,
    elapsed: timer.elapsedMs(),
  };
  output(result);

  if (isDryRun()) printDryRunReport();
  return result;
}

async function forgetYalcBackups(
  projectDir: string,
  linkedPackages: string[],
  restored: ReadonlySet<string>
): Promise<void> {
  const yalcBackups: string[] = [];
  for (const packageName of linkedPackages) {
    if (restored.has(packageName) || !(await isDeclaredConsumerDependency(projectDir, packageName))) {
      yalcBackups.push(packageName);
    }
  }
  if (yalcBackups.length === 0) return;
  for (const packageName of yalcBackups) {
    await discardBackup(projectDir, packageName);
  }
  await updateConsumerState(projectDir, (state) => {
    for (const packageName of yalcBackups) {
      const link = state.links[packageName];
      if (link) link.backupExists = false;
    }
  });
}

async function readYalcLock(yalcLockPath: string, hasYalcLock: boolean): Promise<YalcLock> {
  const lock: YalcLock = { packages: [], replaced: new Map() };
  if (!hasYalcLock) return lock;

  try {
    const lockContent = await readFile(yalcLockPath, "utf-8");
    const packages = objectField(parseJsonObject(lockContent, "yalc.lock"), "packages");
    for (const [name, entry] of Object.entries(packages ?? {})) {
      lock.packages.push(name);
      if (isJsonObject(entry) && entry["replaced"] !== undefined) lock.replaced.set(name, entry["replaced"]);
    }
  } catch (err) {
    throw new UserError(
      "Could not read yalc.lock, which records the version ranges to put back in package.json. Nothing was changed.",
      ["Fix yalc.lock, or delete it to migrate without those ranges, then run knarr migrate again."],
      { cause: err }
    );
  }
  return lock;
}

async function removeYalcLinks(projectDir: string, yalcDir: string, names: Set<string>): Promise<void> {
  const yalcDirs = [yalcDir, await realpath(yalcDir).catch(() => yalcDir)];
  for (const name of names) {
    try {
      validatePackageName(name);
    } catch {
      continue;
    }
    const link = join(projectDir, "node_modules", name);
    try {
      if (!(await lstat(link)).isSymbolicLink()) continue;
      const target = await realpath(link).catch(async () => resolve(dirname(link), await readlink(link)));
      if (!yalcDirs.some((dir) => isPathInside(dir, target))) continue;
    } catch (err) {
      if (isNodeError(err)) continue;
      throw err;
    }
    await removeDir(link);
    consola.info(`Removed node_modules link ${pc.cyan(name)} -> .yalc/`);
  }
}

async function readManifest(pkgPath: string): Promise<{ content: string; pkg: JsonObject } | null> {
  if (!(await exists(pkgPath))) return null;
  try {
    const content = await readFile(pkgPath, "utf-8");
    return { content, pkg: parseJsonObject(content, pkgPath) };
  } catch (err) {
    throw new UserError(
      "Could not read package.json, which still refers to .yalc/.",
      ["Fix package.json, then run knarr migrate again."],
      { cause: err }
    );
  }
}

async function cleanupPackageJson(
  pkgPath: string,
  replaced: Map<string, unknown>
): Promise<{ deleted: Set<string>; restored: Set<string> }> {
  const deleted = new Set<string>();
  const restored = new Set<string>();
  const manifest = await readManifest(pkgPath);
  if (!manifest) return { deleted, restored };
  const { content, pkg } = manifest;

  for (const depField of ["dependencies", "devDependencies", "peerDependencies"]) {
    const deps = objectField(pkg, depField);
    if (!deps) continue;

    for (const [name, version] of Object.entries(deps)) {
      if (typeof version !== "string" || !version.includes(".yalc/")) continue;
      const original = replaced.get(name);
      if (typeof original === "string" && REGISTRY_SPEC_RE.test(original)) {
        deps[name] = original;
        restored.add(name);
        consola.info(`Restored ${pc.cyan(name)} to ${original}`);
        continue;
      }
      delete deps[name];
      deleted.add(name);
      const reason =
        original === undefined
          ? "yalc.lock records no version range for it"
          : 'the "replaced" value in yalc.lock is not a plain version range';
      consola.warn(`Not restoring ${name}: ${reason}. Removed its ${depField} entry instead.`);
    }
  }

  if (deleted.size + restored.size > 0) {
    const indent = content.match(/^([ \t]+)"/m)?.[1] || "  ";
    await atomicWriteFile(pkgPath, JSON.stringify(pkg, null, indent) + "\n");
    consola.success("Cleaned up package.json");
  }
  return { deleted, restored };
}

async function resolveMigrationSources(
  packages: string[],
  options: MigrateOptions
): Promise<Array<{ packageName: string; sourcePath: string }>> {
  if (options.from) {
    if (packages.length > 1) {
      consola.warn("--from is only used for one-package migrations; source paths are needed per package.");
      if (options.yes || isJsonOutput()) {
        return [];
      }
    } else {
      const sourcePath = resolve(options.from);
      const sourceName = await readPackageNameFromSource(sourcePath);
      if (packages.length === 1 && packages[0] !== sourceName) {
        consola.warn(
          `yalc.lock lists ${packages[0]}, but ${sourcePath} is ${sourceName}; linking ${sourceName}.`
        );
      }
      return [{ packageName: sourceName, sourcePath }];
    }
  }

  if (packages.length <= 1 || options.yes || isJsonOutput()) {
    return [];
  }

  const sources: Array<{ packageName: string; sourcePath: string }> = [];
  for (const packageName of packages) {
    const input = await consola.prompt(
      `Source path for ${packageName} (leave blank to skip):`,
      { type: "text", default: "" }
    );
    if (typeof input !== "string" || !input.trim()) continue;

    const sourcePath = resolve(input.trim());
    const sourceName = await readPackageNameFromSource(sourcePath);
    if (sourceName !== packageName) {
      consola.warn(
        `yalc.lock lists ${packageName}, but ${sourcePath} is ${sourceName}; linking ${sourceName}.`
      );
    }
    sources.push({ packageName: sourceName, sourcePath });
  }

  return sources;
}
