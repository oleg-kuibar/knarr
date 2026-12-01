import { defineCommand } from "citty";
import { basename, join, resolve } from "node:path";
import { lstat, readFile, stat } from "node:fs/promises";
import { consola } from "../utils/console.js";
import { pc } from "../utils/colors.js";
import {
  cleanStaleConsumers,
  readConsumerStateSafe,
  corruptRegistryHint,
  readConsumersRegistrySafe,
  recordConfigEdit,
  updateConsumerState,
} from "../core/tracker.js";
import { getStoreEntry, listStoreEntries } from "../core/store.js";
import { resolveInjectionTarget } from "../core/injector.js";
import { exists, isNodeError } from "../utils/fs.js";
import {
  getConsumerKnarrDir,
  getConsumerStatePath,
  getConsumersPath,
  getStorePath,
} from "../utils/paths.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { detectBundler } from "../utils/bundler-detect.js";
import {
  ensureGitignore,
  ensureRestoreHook,
  LEGACY_POSTINSTALL_RESTORE_COMMAND,
  RESTORE_SCRIPT_NAME,
  usesKnarrRestoreCommand,
  usesLocalRestoreScript,
  usesSelfResolvingKnarrCommand,
  writeRestoreScript,
} from "../utils/init-helpers.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { isDryRun, isJsonOutput } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import { objectField, readJsonObject, stringField, type JsonObject } from "../utils/json.js";

export interface CheckResult {
  name: string;
  status: "pass" | "fail" | "warn";
  message: string;
  fixable: boolean;
  fixed: boolean;
  fixes: string[];
  unfixableReason: string | null;
}

export interface DoctorDiagnostics {
  results: CheckResult[];
  failures: number;
  warnings: number;
  fixed: number;
  plannedFixes: number;
  dryRun: boolean;
}

type PartialCheckResult = Omit<CheckResult, "fixable" | "fixed" | "fixes" | "unfixableReason"> &
  Partial<Pick<CheckResult, "fixable" | "fixed" | "fixes" | "unfixableReason">>;

export async function runDoctorDiagnostics(
  consumerPath: string,
  options: { fix?: boolean } = {}
): Promise<DoctorDiagnostics> {
  const results: CheckResult[] = [];
  const dryRun = isDryRun();
  const shouldFix = options.fix === true;
  const repairPrefix = dryRun ? "Would " : "";

  async function addCheck(
    check: PartialCheckResult,
    fix?: () => Promise<string | null>
  ): Promise<void> {
    const result: CheckResult = {
      fixable: false,
      fixed: false,
      fixes: [],
      unfixableReason: null,
      ...check,
    };

    if (shouldFix && result.fixable && fix) {
      const fixMessage = await fix();
      if (fixMessage) {
        result.fixed = !dryRun;
        result.fixes.push(`${repairPrefix}${fixMessage}`);
      }
    }

    results.push(result);
  }

  const projectPackageManager = await inspectProjectPackageManager(
    consumerPath
  );
  const resolvedPackageManager = projectPackageManager.resolve();
  const pm = resolvedPackageManager.packageManager;
  const isPnpProject = !resolvedPackageManager.nodeModulesCompatible;
  const canFixConsumerSetup = !isPnpProject;
  const pnpFixBlockedReason =
    "Yarn PnP has no node_modules tree for Knarr to manage. Set `nodeLinker: node-modules` or `nodeLinker: pnpm`, run `yarn install`, then re-run `knarr doctor --fix`.";

  const storePath = getStorePath();
  if (await exists(storePath)) {
    const entries = await listStoreEntries();
    await addCheck({
      name: "Store directory",
      status: "pass",
      message: `${entries.length} entries in ${storePath}`,
    });
  } else {
    await addCheck({
      name: "Store directory",
      status: "warn",
      message: `Store not found at ${storePath}. Run 'knarr publish' to create it.`,
    });
  }

  const consumersPath = getConsumersPath();
  const { registry, reliable: registryReliable } = await readConsumersRegistrySafe();
  if (!registryReliable) {
    await addCheck({
      name: "Global registry",
      status: "fail",
      message: `${consumersPath} is corrupt or unreadable.`,
      unfixableReason: corruptRegistryHint(),
    });
  } else if (await exists(consumersPath)) {
    const total = Object.values(registry).flat().length;
    await addCheck({
      name: "Global registry",
      status: "pass",
      message: `${Object.keys(registry).length} packages, ${total} consumer registrations`,
    });
  } else {
    await addCheck({
      name: "Global registry",
      status: "warn",
      message: "No consumers registered yet. Use 'knarr add' to link packages.",
    });
  }

  const staleRegistry = await findStaleRegistryEntries(registry);
  const staleTotal = staleRegistry.missingDirectories + staleRegistry.missingLinks;
  if (staleTotal > 0) {
    await addCheck(
      {
        name: "Stale registry entries",
        status: "warn",
        message:
          `${staleTotal} stale consumer registration(s) found` +
          (staleRegistry.unreadableConsumers > 0
            ? `; ${staleRegistry.unreadableConsumers} unreadable state file(s) skipped`
            : ""),
        fixable: true,
      },
      async () => {
        const cleaned = await cleanStaleConsumers({ removeMissingLinks: true });
        return `remove ${cleaned.removedConsumers} stale consumer registration(s)`;
      }
    );
  }

  const statePath = getConsumerStatePath(consumerPath);
  const knarrDir = getConsumerKnarrDir(consumerPath);
  const knarrDirKind = await pathKind(knarrDir);
  let stateExists = await exists(statePath);
  let { state, reliable } = await readConsumerStateSafe(consumerPath);
  const knarrDirBlockedReason =
    knarrDirKind === "file" ? `Move or delete ${knarrDir}, then run 'knarr init'.` : undefined;
  const restoreHookBlockedReason = isPnpProject ? pnpFixBlockedReason : knarrDirBlockedReason;
  const restoreHookFix = restoreHookBlockedReason
    ? { fixable: false, unfixableReason: restoreHookBlockedReason }
    : { fixable: true, unfixableReason: null };

  if (knarrDirBlockedReason) {
    await addCheck({
      name: "Consumer state",
      status: "fail",
      message: `${knarrDir} exists but is not a directory.`,
      unfixableReason: knarrDirBlockedReason,
    });
    reliable = false;
  } else if (!stateExists) {
    const check: CheckResult = {
      name: "Consumer state",
      status: "warn",
      message: "No .knarr/state.json found.",
      fixable: canFixConsumerSetup,
      fixed: false,
      fixes: [],
      unfixableReason: canFixConsumerSetup ? null : pnpFixBlockedReason,
    };
    if (shouldFix && check.fixable) {
      await updateConsumerState(consumerPath, (state) => {
        state.packageManager = pm;
        state.role = "consumer";
      });
      check.fixed = !dryRun;
      check.fixes.push(`${repairPrefix}create .knarr/state.json`);
      stateExists = await exists(statePath);
      ({ state, reliable } = await readConsumerStateSafe(consumerPath));
    }
    results.push(check);
  } else if (!reliable) {
    await addCheck({
      name: "Consumer state",
      status: "fail",
      message:
        "state.json is corrupt or unreadable. Delete .knarr/state.json and re-run 'knarr add' for each package.",
      unfixableReason: "Corrupt state may contain links Knarr cannot safely reconstruct.",
    });
  }

  const links = reliable ? Object.entries(state.links) : [];
  if (reliable && stateExists) {
    if (links.length > 0) {
      await addCheck({
        name: "Consumer state",
        status: "pass",
        message: `${links.length} linked package(s)`,
      });
    } else {
      await addCheck({
        name: "Consumer state",
        status: "warn",
        message: "No packages linked. Use 'knarr add' to link a package.",
      });
    }
  }

  for (const [name, link] of links) {
    const entry = await getStoreEntry(name, link.version);
    if (!entry) {
      await addCheck({
        name: `Store: ${name}`,
        status: "fail",
        message: `Store entry missing for ${name}@${link.version}. Re-publish it.`,
      });
    } else if (entry.meta.contentHash !== link.contentHash) {
      await addCheck({
        name: `Store: ${name}`,
        status: "warn",
        message: `Store has newer content. Run 'knarr update' to sync.`,
      });
    } else {
      await addCheck({
        name: `Store: ${name}`,
        status: "pass",
        message: `${name}@${link.version} in sync`,
      });
    }

    let nmPath: string;
    try {
      nmPath = await resolveInjectionTarget(
        consumerPath,
        name,
        link.packageManager,
        link.version,
        { warnOnFallback: false }
      );
    } catch (err) {
      await addCheck({
        name: `node_modules: ${name}`,
        status: "fail",
        message: `Cannot resolve package target. ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (!(await exists(nmPath))) {
      await addCheck({
        name: `node_modules: ${name}`,
        status: "fail",
        message: `Missing from node_modules. Run 'knarr restore'.`,
      });
    } else {
      try {
        const nmPkg = await readJsonObject(join(nmPath, "package.json"));
        const nmName = stringField(nmPkg, "name");
        const nmVersion = stringField(nmPkg, "version");
        if (nmName && nmName !== name) {
          await addCheck({
            name: `node_modules: ${name}`,
            status: "fail",
            message: `node_modules target contains package "${nmName}". Run your package manager install, then 'knarr restore'.`,
          });
        } else if (nmVersion && nmVersion !== link.version) {
          await addCheck({
            name: `node_modules: ${name}`,
            status: "warn",
            message: `node_modules has v${nmVersion} but Knarr linked v${link.version}. Run 'knarr restore'.`,
          });
        } else {
          await addCheck({
            name: `node_modules: ${name}`,
            status: "pass",
            message: "present",
          });
        }
      } catch {
        await addCheck({
          name: `node_modules: ${name}`,
          status: "pass",
          message: "present",
        });
      }
    }
  }

  await addCheck({
    name: "Package manager",
    status: "pass",
    message: pm,
  });

  if (resolvedPackageManager.yarnLinkerDiagnostic) {
    await addCheck({
      name: "Yarn linker",
      ...resolvedPackageManager.yarnLinkerDiagnostic,
    });
  }

  const bundler = await detectBundler(consumerPath);
  if (bundler.type) {
    await addCheck({
      name: "Bundler",
      status: "pass",
      message: `${bundler.type}${bundler.configFile ? ` (${bundler.configFile})` : ""}`,
    });
  } else {
    await addCheck({
      name: "Bundler",
      status: "warn",
      message: "No bundler config detected",
    });
  }

  if (bundler.type === "vite" && bundler.configFile) {
    const { addKnarrVitePlugin, hasKnarrVitePlugin } = await import("../utils/vite-config.js");
    const vite = await hasKnarrVitePlugin(bundler.configFile);
    if (vite.error) {
      await addCheck({
        name: "Vite integration",
        status: "warn",
        message: vite.error,
      });
    } else if (!vite.configured) {
      const check: CheckResult = {
        name: "Vite integration",
        status: "warn",
        message: "Knarr Vite plugin is missing.",
        fixable: canFixConsumerSetup,
        fixed: false,
        fixes: [],
        unfixableReason: canFixConsumerSetup ? null : pnpFixBlockedReason,
      };
      if (shouldFix && check.fixable) {
        const result = await addKnarrVitePlugin(bundler.configFile);
        if (result.modified) {
          check.fixed = !dryRun;
          check.fixes.push(`${repairPrefix}add Knarr Vite plugin to ${basename(bundler.configFile)}`);
        } else if (result.error) {
          check.unfixableReason = result.error;
        }
      }
      results.push(check);
    } else {
      await addCheck({
        name: "Vite integration",
        status: "pass",
        message: "Knarr plugin configured",
      });
    }
  }

  if (bundler.type === "next" && bundler.configFile) {
    const { addToTranspilePackages, hasTranspilePackage } = await import("../utils/nextjs-config.js");
    for (const [name] of links) {
      const transpile = await hasTranspilePackage(bundler.configFile, name);
      if (transpile.configured) {
        await addCheck({
          name: `Next.js integration: ${name}`,
          status: "pass",
          message: "transpilePackages configured",
        });
        continue;
      }

      const check: CheckResult = {
        name: `Next.js integration: ${name}`,
        status: "warn",
        message: `${name} is missing from transpilePackages.`,
        fixable: !transpile.error && canFixConsumerSetup,
        fixed: false,
        fixes: [],
        unfixableReason: transpile.error ?? (canFixConsumerSetup ? null : pnpFixBlockedReason),
      };
      if (shouldFix && check.fixable) {
        const result = await addToTranspilePackages(bundler.configFile, name);
        if (result.modified) {
          await recordConfigEdit(consumerPath, name, "transpilePackages").catch((err: unknown) => {
            consola.warn(
              `Added ${name} to transpilePackages but could not record it in .knarr/state.json, so 'knarr remove' will leave it: ${err instanceof Error ? err.message : String(err)}`
            );
          });
          check.fixed = !dryRun;
          check.fixes.push(`${repairPrefix}add ${name} to transpilePackages in ${basename(bundler.configFile)}`);
        } else if (result.error) {
          check.unfixableReason = result.error;
        }
      }
      results.push(check);
    }
  }

  const gitignorePath = join(consumerPath, ".gitignore");
  const gitignoreIgnored = await gitignoreIncludesKnarr(gitignorePath);
  if (gitignoreIgnored) {
    await addCheck({
      name: ".gitignore",
      status: "pass",
      message: ".knarr/ is ignored",
    });
  } else {
    await addCheck(
      {
        name: ".gitignore",
        status: "warn",
        message: ".knarr/ not in .gitignore.",
        fixable: canFixConsumerSetup,
        unfixableReason: canFixConsumerSetup ? null : pnpFixBlockedReason,
      },
      async () => {
        const changed = await ensureGitignore(gitignorePath);
        return changed ? "add .knarr/ to .gitignore" : null;
      }
    );
  }

  const pkgPath = join(consumerPath, "package.json");
  if (await exists(pkgPath)) {
    const pkg = await readJsonFile(pkgPath);
    const postinstall = pkg ? objectField(pkg, "scripts")?.["postinstall"] : undefined;
    if (typeof postinstall === "string" && usesLocalRestoreScript(postinstall)) {
      if (await exists(join(consumerPath, ".knarr", RESTORE_SCRIPT_NAME))) {
        await addCheck({
          name: "Postinstall restore",
          status: "pass",
          message: "postinstall re-applies links via .knarr/restore.cjs",
        });
      } else {
        await addCheck(
          {
            name: "Postinstall restore",
            status: "warn",
            message: ".knarr/restore.cjs is missing, so installs won't re-apply links.",
            ...restoreHookFix,
          },
          async () => {
            await writeRestoreScript(consumerPath);
            return "write .knarr/restore.cjs";
          }
        );
      }
    } else if (typeof postinstall === "string" && usesKnarrRestoreCommand(postinstall)) {
      if (await canVerifyKnarrForPostinstall(consumerPath, pkg, postinstall)) {
        await addCheck({
          name: "Postinstall restore",
          status: "pass",
          message: "postinstall runs knarr restore",
        });
      } else if (postinstall.includes(LEGACY_POSTINSTALL_RESTORE_COMMAND)) {
        // Knarr's own pre-0.2 hook: it silently does nothing after `npx knarr use`.
        // Upgrade it to the hook that records the CLI path in .knarr/restore.cjs.
        await addCheck(
          {
            name: "Postinstall restore",
            status: "warn",
            message:
              "postinstall runs knarr restore, but no local knarr dependency or binary was found, so installs silently drop links.",
            ...restoreHookFix,
          },
          async () => {
            await ensureRestoreHook(consumerPath);
            return "upgrade postinstall restore hook (works without a global knarr)";
          }
        );
      } else {
        await addCheck({
          name: "Postinstall restore",
          status: "warn",
          message: "postinstall runs knarr restore, but no local knarr dependency or binary was found.",
          unfixableReason: "Install knarr as a devDependency for reliable auto-restore, or ensure a global knarr binary is available during installs.",
        });
      }
    } else if (typeof postinstall === "string") {
      await addCheck({
        name: "Postinstall restore",
        status: "warn",
        message: "postinstall exists but does not run knarr restore.",
        unfixableReason: "Existing postinstall scripts are not merged automatically.",
      });
    } else {
      await addCheck(
        {
          name: "Postinstall restore",
          status: "warn",
          message: "postinstall restore hook is missing.",
          ...restoreHookFix,
        },
        async () => {
          await ensureRestoreHook(consumerPath);
          return "add postinstall restore hook to package.json";
        }
      );
    }
  } else {
    await addCheck({
      name: "Postinstall restore",
      status: "warn",
      message: "No package.json found.",
    });
  }

  // Keep in sync with package.json#engines.node.
  const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map((n) => parseInt(n, 10));
  if (nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 22)) {
    await addCheck({
      name: "Node.js version",
      status: "pass",
      message: `v${process.versions.node}`,
    });
  } else {
    await addCheck({
      name: "Node.js version",
      status: "fail",
      message: `v${process.versions.node}; Knarr requires Node.js >= 22.22`,
    });
  }

  const failCount = results.filter((r) => r.status === "fail").length;
  const warnCount = results.filter((r) => r.status === "warn").length;
  const fixedCount = results.filter((r) => r.fixed).length;
  const plannedFixCount = dryRun
    ? results.reduce((sum, r) => sum + r.fixes.length, 0)
    : 0;

  return {
    results,
    failures: failCount,
    warnings: warnCount,
    fixed: fixedCount,
    plannedFixes: plannedFixCount,
    dryRun,
  };
}

export default defineCommand({
  meta: {
    name: "doctor",
    description: "Run diagnostic checks on your Knarr setup",
  },
  args: {
    fix: {
      type: "boolean",
      description: "Apply safe automatic repairs",
      default: false,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    const consumerPath = resolve(".");

    consola.info(
      args.fix
        ? `Running Knarr diagnostics with safe fixes...\n`
        : "Running Knarr diagnostics...\n"
    );

    const diagnostics = await runDoctorDiagnostics(consumerPath, {
      fix: args.fix,
    });

    const icons = {
      pass: pc.green("PASS"),
      fail: pc.red("FAIL"),
      warn: pc.yellow("WARN"),
    };

    for (const r of diagnostics.results) {
      consola.log(`  ${icons[r.status]} ${r.name}: ${pc.dim(r.message)}`);
      for (const fix of r.fixes) {
        consola.log(`    ${pc.cyan(isDryRun() ? "PLAN" : "FIX")} ${pc.dim(fix)}`);
      }
      if (r.unfixableReason) {
        consola.log(`    ${pc.yellow("!")} ${pc.dim(r.unfixableReason)}`);
      }
    }

    consola.log("");
    if (diagnostics.plannedFixes > 0) {
      consola.info(`${diagnostics.plannedFixes} fix(es) would be applied`);
    } else if (diagnostics.fixed > 0) {
      consola.success(`Applied ${diagnostics.fixed} fix(es)`);
    }

    if (diagnostics.failures > 0) {
      consola.error(`${diagnostics.failures} issue(s) found that need attention`);
    } else if (diagnostics.warnings > 0) {
      consola.warn(`${diagnostics.warnings} warning(s), but no critical issues`);
    } else {
      consola.success("All checks passed!");
    }

    output(diagnostics);

    if (diagnostics.results.some((r) => r.status === "fail" && !r.fixed)) {
      process.exitCode = 1;
    }

    if (args.fix && isDryRun() && !isJsonOutput()) {
      printDryRunReport();
    }
  },
});

async function findStaleRegistryEntries(
  registry: Record<string, string[]>
): Promise<{
  missingDirectories: number;
  missingLinks: number;
  unreadableConsumers: number;
}> {
  let missingDirectories = 0;
  let missingLinks = 0;
  let unreadableConsumers = 0;

  for (const [pkgName, consumers] of Object.entries(registry)) {
    for (const consumerPath of consumers) {
      if (!(await exists(consumerPath))) {
        missingDirectories++;
        continue;
      }
      const { state, reliable } = await readConsumerStateSafe(consumerPath);
      if (!reliable) {
        unreadableConsumers++;
        continue;
      }
      if (!state.links[pkgName]) {
        missingLinks++;
      }
    }
  }

  return { missingDirectories, missingLinks, unreadableConsumers };
}

async function gitignoreIncludesKnarr(gitignorePath: string): Promise<boolean> {
  try {
    const content = await readFile(gitignorePath, "utf-8");
    return content.split("\n").some((line) => {
      const trimmed = line.trim();
      return (
        trimmed === ".knarr/" ||
        trimmed === ".knarr" ||
        trimmed === "/.knarr/" ||
        trimmed === "/.knarr"
      );
    });
  } catch {
    return false;
  }
}

async function pathKind(path: string): Promise<"missing" | "file" | "dir"> {
  try {
    const s = await stat(path);
    return s.isDirectory() ? "dir" : "file";
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
      return (await lstat(path).then(() => true, () => false)) ? "file" : "missing";
    }
    return "file";
  }
}

async function canVerifyKnarrForPostinstall(
  consumerPath: string,
  pkg: JsonObject | null,
  postinstall: string
): Promise<boolean> {
  if (usesSelfResolvingKnarrCommand(postinstall)) return true;
  if (declaresKnarrDependency(pkg)) return true;
  return (
    await exists(join(consumerPath, "node_modules", ".bin", "knarr")) ||
    await exists(join(consumerPath, "node_modules", ".bin", "knarr.cmd"))
  );
}

function declaresKnarrDependency(pkg: JsonObject | null): boolean {
  if (!pkg) return false;
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some(
    (field) => objectField(pkg, field)?.["knarr"] !== undefined
  );
}

async function readJsonFile(path: string): Promise<JsonObject | null> {
  try {
    return await readJsonObject(path);
  } catch {
    return null;
  }
}
