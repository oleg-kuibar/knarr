import { defineCommand } from "citty";
import { basename, join, resolve } from "node:path";
import { lstat, readFile, stat } from "node:fs/promises";
import { consola } from "../utils/console.js";
import { pc } from "../utils/colors.js";
import {
  cleanStaleConsumers,
  readConsumerState,
  readConsumersRegistrySafe,
  recordConfigEdit,
  updateConsumerState,
} from "../core/tracker.js";
import { getStoreEntry, listStoreEntries } from "../core/store.js";
import { describeCopyDrift, linkedTargetIsKnarrCopy, resolveInjectionTarget } from "../core/injector.js";
import { exists, isNodeError } from "../utils/fs.js";
import {
  getConsumerKnarrDir,
  getConsumerStatePath,
  getConsumersPath,
  getStorePath,
} from "../utils/paths.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { hasPinnedKnarr, KNARR_DEV_DEPENDENCY } from "../utils/knarr-install.js";
import { detectBundler, viteFrameworkInstructions } from "../utils/bundler-detect.js";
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
import {
  objectField,
  parseJsonObject,
  readJsonObject,
  stringField,
  type JsonObject,
} from "../utils/json.js";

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
  failureCount: number;
  warningCount: number;
  fixedCount: number;
  plannedFixCount: number;
  dryRun: boolean;
}

type CheckInput = Pick<CheckResult, "name" | "message"> &
  (
    | { status: "pass"; unfixableReason?: null }
    | { status: "fail" | "warn"; unfixableReason: string | null }
  );

const MANUAL_STEP = {
  publish: "doctor does not publish packages. Run 'knarr publish' in the package directory.",
  inject: "doctor does not copy files into node_modules. Run 'knarr restore' or 'knarr update'.",
  link: "doctor does not link packages. Run 'knarr add <path>' in this project.",
} as const;

export async function runDoctorDiagnostics(
  consumerPath: string,
  options: { fix?: boolean } = {}
): Promise<DoctorDiagnostics> {
  const results: CheckResult[] = [];
  const dryRun = isDryRun();
  const shouldFix = options.fix === true;
  const repairPrefix = dryRun ? "Would " : "";

  async function addCheck(
    check: CheckInput,
    fix?: () => Promise<string | null | { declined: string }>
  ): Promise<void> {
    const unfixableReason = check.unfixableReason ?? null;
    const result: CheckResult = {
      name: check.name,
      status: check.status,
      message: check.message,
      fixable: check.status !== "pass" && unfixableReason === null,
      fixed: false,
      fixes: [],
      unfixableReason,
    };

    if (shouldFix && result.fixable && fix) {
      try {
        const outcome = await fix();
        if (typeof outcome === "string") {
          result.fixed = !dryRun;
          result.fixes.push(`${repairPrefix}${outcome}`);
        } else if (outcome !== null) {
          result.fixable = false;
          result.unfixableReason = outcome.declined;
        }
      } catch (err) {
        result.status = "fail";
        result.fixable = false;
        result.unfixableReason = err instanceof Error ? err.message : String(err);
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
  const pnpFixBlockedReason =
    "Yarn PnP has no node_modules tree for Knarr to manage. Set `nodeLinker: node-modules` or `nodeLinker: pnpm`, run `yarn install`, then re-run `knarr doctor --fix`.";

  const pkgPath = join(consumerPath, "package.json");
  const consumerPkg = await readConsumerPackageJson(pkgPath);
  const unparseablePkgReason = `${pkgPath} is not valid JSON, so Knarr will not edit this project. Fix the syntax, then re-run 'knarr doctor --fix'.`;
  const consumerSetupBlockedReason = isPnpProject
    ? pnpFixBlockedReason
    : consumerPkg.kind === "missing"
      ? `There is no package.json in ${consumerPath}, so it is not a project Knarr can set up. Run 'knarr doctor --fix' from your project root.`
      : consumerPkg.kind === "unparseable"
        ? unparseablePkgReason
        : null;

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
      unfixableReason: MANUAL_STEP.publish,
    });
  }

  const consumersPath = getConsumersPath();
  const { registry, problem: registryProblem } = await readConsumersRegistrySafe();
  if (registryProblem) {
    await addCheck({
      name: "Global registry",
      status: "fail",
      message: registryProblem.message,
      unfixableReason: registryProblem.hint,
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
      unfixableReason: MANUAL_STEP.link,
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
        unfixableReason: null,
      },
      async () => {
        const cleaned = await cleanStaleConsumers({ removeMissingLinks: true });
        return `remove ${cleaned.removedConsumerCount} stale consumer registration(s)`;
      }
    );
  }

  const statePath = getConsumerStatePath(consumerPath);
  const knarrDir = getConsumerKnarrDir(consumerPath);
  const knarrDirKind = await pathKind(knarrDir);
  let stateExists = await exists(statePath);
  let { state, reliable } = await readConsumerState(consumerPath);
  const knarrDirBlockedReason =
    knarrDirKind === "file" ? `Move or delete ${knarrDir}, then run 'knarr init'.` : undefined;
  const restoreHookFix = {
    unfixableReason: (isPnpProject ? pnpFixBlockedReason : knarrDirBlockedReason) ?? null,
  };
  let stateCreatedByFix = false;

  if (knarrDirBlockedReason) {
    await addCheck({
      name: "Consumer state",
      status: "fail",
      message: `${knarrDir} exists but is not a directory.`,
      unfixableReason: knarrDirBlockedReason,
    });
    reliable = false;
  } else if (!stateExists) {
    await addCheck(
      {
        name: "Consumer state",
        status: "warn",
        message: "No .knarr/state.json found.",
        unfixableReason: consumerSetupBlockedReason,
      },
      async () => {
        await updateConsumerState(consumerPath, (draft) => {
          draft.packageManager = pm;
          draft.role = "consumer";
        });
        stateCreatedByFix = true;
        stateExists = await exists(statePath);
        ({ state, reliable } = await readConsumerState(consumerPath));
        return "create .knarr/state.json";
      }
    );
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
  if (reliable && stateExists && !stateCreatedByFix) {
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
        unfixableReason: MANUAL_STEP.link,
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
        unfixableReason: MANUAL_STEP.publish,
      });
    } else if (entry.meta.contentHash !== link.contentHash) {
      await addCheck({
        name: `Store: ${name}`,
        status: "warn",
        message: `Store has newer content. Run 'knarr update' to sync.`,
        unfixableReason: MANUAL_STEP.inject,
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
        unfixableReason:
          "Knarr will not guess a target directory it could not resolve. Run your package manager's install, then re-run doctor.",
      });
      continue;
    }

    const installed = await exists(nmPath);
    const knarrCopy = installed && (await linkedTargetIsKnarrCopy(consumerPath, name, link));
    if (!installed) {
      await addCheck({
        name: `node_modules: ${name}`,
        status: "fail",
        message: `Missing from node_modules. Run 'knarr restore'.`,
        unfixableReason: MANUAL_STEP.inject,
      });
    } else if (!knarrCopy) {
      await addCheck({
        name: `node_modules: ${name}`,
        status: "fail",
        message: `The package manager replaced Knarr's copy. Run 'knarr restore'.`,
        unfixableReason: MANUAL_STEP.inject,
      });
    } else {
      const nmPkg = await readJsonObject(join(nmPath, "package.json")).catch(() => null);
      const nmName = nmPkg ? stringField(nmPkg, "name") : undefined;
      const nmVersion = nmPkg ? stringField(nmPkg, "version") : undefined;
      const foreign = !!nmName && nmName !== name;
      const copyDrift =
        !foreign && entry?.meta.contentHash === link.contentHash
          ? await describeCopyDrift(entry, nmPath)
          : null;
      if (foreign) {
        await addCheck({
          name: `node_modules: ${name}`,
          status: "fail",
          message: `node_modules target contains package "${nmName}". Run your package manager install, then 'knarr restore'.`,
          unfixableReason: `Another package owns that directory, and Knarr will not overwrite "${nmName}".`,
        });
      } else if (copyDrift?.kind === "differs") {
        await addCheck({
          name: `node_modules: ${name}`,
          status: "fail",
          message: `Copy differs from the store: ${copyDrift.detail}. Run 'knarr restore'.`,
          unfixableReason: MANUAL_STEP.inject,
        });
      } else if (copyDrift?.kind === "unreadable") {
        await addCheck({
          name: `node_modules: ${name}`,
          status: "warn",
          message: `Cannot compare with the store: ${copyDrift.reason}`,
          unfixableReason: "Knarr could not read the store entry or the installed copy. Fix the file permissions, then re-run doctor.",
        });
      } else if (nmVersion && nmVersion !== link.version) {
        await addCheck({
          name: `node_modules: ${name}`,
          status: "warn",
          message: `node_modules has v${nmVersion} but Knarr linked v${link.version}. Run 'knarr restore'.`,
          unfixableReason: MANUAL_STEP.inject,
        });
      } else {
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

  const yarnLinker = resolvedPackageManager.yarnLinkerDiagnostic;
  if (yarnLinker) {
    await addCheck(
      yarnLinker.status === "pass"
        ? { name: "Yarn linker", status: "pass", message: yarnLinker.message }
        : {
            name: "Yarn linker",
            status: yarnLinker.status,
            message: yarnLinker.message,
            unfixableReason: "doctor does not edit .yarnrc.yml.",
          }
    );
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
      unfixableReason: "doctor does not add a bundler to your project.",
    });
  }

  const viteConfigFile = bundler.type === "vite" ? bundler.configFile : undefined;
  if (viteConfigFile) {
    const { addKnarrVitePlugin, hasKnarrVitePlugin, KNARR_NOT_INSTALLED } = await import("../utils/vite-config.js");
    const vite = await hasKnarrVitePlugin(viteConfigFile);
    if (vite.error) {
      await addCheck({
        name: "Vite integration",
        status: "warn",
        message: vite.error,
        unfixableReason: `Knarr cannot read ${basename(viteConfigFile)}, so it will not rewrite it.`,
      });
    } else if (!vite.configured) {
      await addCheck(
        {
          name: "Vite integration",
          status: "warn",
          message: "Knarr Vite plugin is missing.",
          unfixableReason: consumerSetupBlockedReason,
        },
        async () => {
          const result = await addKnarrVitePlugin(viteConfigFile, () => hasPinnedKnarr(consumerPath));
          if (result.error === KNARR_NOT_INSTALLED) {
            const install = resolvedPackageManager.formatCommand(
              resolvedPackageManager.installCommand([KNARR_DEV_DEPENDENCY], { dev: true })
            );
            return {
              declined: `The plugin imports knarr/vite, and doctor does not run installs. Run '${install}' and 'knarr restore', then re-run 'knarr doctor --fix'.`,
            };
          }
          if (result.error) return { declined: result.error };
          return result.modified
            ? `add Knarr Vite plugin to ${basename(viteConfigFile)}`
            : null;
        }
      );
    } else {
      await addCheck({
        name: "Vite integration",
        status: "pass",
        message: "Knarr plugin configured",
      });
    }
  }

  const frameworkInstructions = viteFrameworkInstructions(
    bundler,
    resolvedPackageManager.formatCommand(resolvedPackageManager.installCommand(["knarr"], { dev: true }))
  );
  if (frameworkInstructions && bundler.configFile) {
    const { hasKnarrVitePlugin } = await import("../utils/vite-config.js");
    const vite = await hasKnarrVitePlugin(bundler.configFile);
    await addCheck(
      vite.configured
        ? { name: "Vite integration", status: "pass", message: "Knarr plugin configured" }
        : {
            name: "Vite integration",
            status: "warn",
            message: frameworkInstructions,
            unfixableReason: `doctor does not rewrite ${basename(bundler.configFile)}.`,
          }
    );
  }

  const nextConfigFile = bundler.type === "next" ? bundler.configFile : undefined;
  if (nextConfigFile) {
    const { addToTranspilePackages, hasTranspilePackage } = await import("../utils/nextjs-config.js");
    for (const [name] of links) {
      const transpile = await hasTranspilePackage(nextConfigFile, name);
      if (transpile.configured) {
        await addCheck({
          name: `Next.js integration: ${name}`,
          status: "pass",
          message: "transpilePackages configured",
        });
        continue;
      }

      await addCheck(
        {
          name: `Next.js integration: ${name}`,
          status: "warn",
          message: `${name} is missing from transpilePackages.`,
          unfixableReason: transpile.error ?? consumerSetupBlockedReason,
        },
        async () => {
          const result = await addToTranspilePackages(nextConfigFile, name);
          if (result.error) return { declined: result.error };
          if (!result.modified) return null;
          await recordConfigEdit(consumerPath, name, "transpilePackages").catch((err: unknown) => {
            consola.warn(
              `Added ${name} to transpilePackages but could not record it in .knarr/state.json, so 'knarr remove' will leave it: ${err instanceof Error ? err.message : String(err)}`
            );
          });
          return `add ${name} to transpilePackages in ${basename(nextConfigFile)}`;
        }
      );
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
        unfixableReason: consumerSetupBlockedReason,
      },
      async () => {
        const changed = await ensureGitignore(gitignorePath);
        return changed ? "add .knarr/ to .gitignore" : null;
      }
    );
  }

  if (consumerPkg.kind === "missing") {
    await addCheck({
      name: "Postinstall restore",
      status: "warn",
      message: "No package.json found.",
      unfixableReason: `There is no package.json in ${consumerPath} to add a postinstall hook to.`,
    });
  } else if (consumerPkg.kind === "unparseable") {
    await addCheck({
      name: "Postinstall restore",
      status: "fail",
      message: `${pkgPath} is not valid JSON.`,
      unfixableReason: unparseablePkgReason,
    });
  } else {
    const pkg = consumerPkg.pkg;
    const postinstall = objectField(pkg, "scripts")?.["postinstall"];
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
      unfixableReason: "doctor cannot upgrade Node.js. Install Node.js >= 22.22.",
    });
  }

  const unresolved = results.filter((r) => !r.fixed);
  const failCount = unresolved.filter((r) => r.status === "fail").length;
  const warnCount = unresolved.filter((r) => r.status === "warn").length;
  const fixedCount = results.filter((r) => r.fixed).length;
  const plannedFixCount = dryRun
    ? results.reduce((sum, r) => sum + r.fixes.length, 0)
    : 0;

  return {
    results,
    failureCount: failCount,
    warningCount: warnCount,
    fixedCount,
    plannedFixCount,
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
    if (diagnostics.plannedFixCount > 0) {
      consola.info(`${diagnostics.plannedFixCount} fix(es) would be applied`);
    } else if (diagnostics.fixedCount > 0) {
      consola.success(`Applied ${diagnostics.fixedCount} fix(es)`);
    }

    if (diagnostics.failureCount > 0) {
      consola.error(`${diagnostics.failureCount} issue(s) found that need attention`);
    } else if (diagnostics.warningCount > 0) {
      consola.warn(`${diagnostics.warningCount} warning(s), but no critical issues`);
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
      const { state, reliable } = await readConsumerState(consumerPath);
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

type ConsumerPackageJson =
  | { kind: "missing" }
  | { kind: "unparseable" }
  | { kind: "parsed"; pkg: JsonObject };

async function readConsumerPackageJson(path: string): Promise<ConsumerPackageJson> {
  let content: string;
  try {
    content = await readFile(path, "utf-8");
  } catch {
    return { kind: "missing" };
  }
  try {
    return { kind: "parsed", pkg: parseJsonObject(content, path) };
  } catch {
    return { kind: "unparseable" };
  }
}

async function canVerifyKnarrForPostinstall(
  consumerPath: string,
  pkg: JsonObject,
  postinstall: string
): Promise<boolean> {
  if (usesSelfResolvingKnarrCommand(postinstall)) return true;
  if (declaresKnarrDependency(pkg)) return true;
  return (
    await exists(join(consumerPath, "node_modules", ".bin", "knarr")) ||
    await exists(join(consumerPath, "node_modules", ".bin", "knarr.cmd"))
  );
}

function declaresKnarrDependency(pkg: JsonObject): boolean {
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some(
    (field) => objectField(pkg, field)?.["knarr"] !== undefined
  );
}
