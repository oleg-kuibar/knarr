import { dirname, extname, join, normalize, resolve } from "node:path";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import type { ModuleNode, Plugin, UserConfig, WatchOptions } from "vite";
import { objectField, parseJsonObject } from "./utils/json.js";
import type { JsonObject } from "./utils/json.js";
import { normalizePath } from "./utils/paths.js";
import { createLinkedPackagesReader } from "./utils/plugin-state.js";
import type { LinkedBuilds } from "./utils/plugin-state.js";
import { validatePackageName } from "./utils/validators.js";

function readManifestSync(dir: string): JsonObject | undefined {
  try {
    return parseJsonObject(readFileSync(join(dir, "package.json"), "utf-8"), dir);
  } catch {
    return undefined;
  }
}

function findInstalledPackageDir(fromDir: string, name: string): string | undefined {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function findConsumerRoot(viteRoot: string): string {
  const start = resolve(viteRoot);
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".knarr", "state.json")) || existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const KNARR_DIR_EXCEPT_STATE = /[\\/]\.knarr[\\/](?!state\.json$)/;

const ENTRY_CONDITIONS = ["import", "module", "browser", "default", "require"];
const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx"]);

function conditionalTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const conditions = value as JsonObject;
  for (const condition of ENTRY_CONDITIONS) {
    const target = conditionalTarget(conditions[condition]);
    if (target) return target;
  }
  return undefined;
}

function mainEntry(manifest: JsonObject): string | undefined {
  const exportsField = manifest["exports"];
  if (exportsField !== undefined) {
    const isSubpathMap =
      typeof exportsField === "object" &&
      exportsField !== null &&
      !Array.isArray(exportsField) &&
      Object.keys(exportsField).some((key) => key.startsWith("."));
    return conditionalTarget(isSubpathMap ? (exportsField as JsonObject)["."] : exportsField);
  }
  for (const field of ["module", "main"]) {
    const value = manifest[field];
    if (typeof value === "string") return value;
  }
  return "index.js";
}

function isEsmPackage(packageDir: string): boolean {
  const manifest = readManifestSync(packageDir);
  if (!manifest) return false;
  const ext = extname(mainEntry(manifest) ?? "");
  return ext === ".mjs" || (manifest["type"] === "module" && ext !== ".cjs");
}

function jsEntryPath(packageDir: string, manifest: JsonObject): string | undefined {
  const entry = mainEntry(manifest);
  if (!entry) return undefined;
  const ext = extname(entry);
  const entryPath = join(packageDir, entry);
  if (ext === "") return [`${entryPath}.js`, join(entryPath, "index.js")].find((path) => existsSync(path));
  return JS_EXTENSIONS.has(ext) && existsSync(entryPath) ? entryPath : undefined;
}

const ESM_SYNTAX = /(?:^|[;}])\s*(?:import|export)\b\s*[\w$*{"']/m;
const COMMONJS_SYNTAX = /\bmodule\.exports\b|\bexports\s*[.[,)]|\brequire\s*\(/;

function isCommonJsPackage(packageDir: string): boolean {
  const manifest = readManifestSync(packageDir);
  const entryPath = manifest && jsEntryPath(packageDir, manifest);
  if (!entryPath) return false;
  const ext = extname(entryPath);
  if (ext === ".mjs" || (ext !== ".cjs" && manifest["type"] === "module")) return false;
  try {
    const source = readFileSync(entryPath, "utf-8");
    return COMMONJS_SYNTAX.test(source) && !ESM_SYNTAX.test(source);
  } catch {
    return false;
  }
}

function includesPackage(include: string[], pkg: string): boolean {
  return include.some((entry) => entry === pkg || entry.startsWith(`${pkg}/`));
}

/**
 * `linked > dep` entries for optimizeDeps.include. Excluding a linked package also
 * stops Vite from scanning its imports, so its CommonJS dependencies would reach the
 * browser unconverted.
 */
function linkedDependencyIncludes(nodeModulesDir: string, excludedPackages: string[]): string[] {
  const excluded = new Set(excludedPackages);
  const includes: string[] = [];
  for (const pkg of excludedPackages) {
    let pkgDir: string;
    try {
      pkgDir = realpathSync(join(nodeModulesDir, pkg));
    } catch {
      continue;
    }
    const deps = objectField(readManifestSync(pkgDir) ?? {}, "dependencies");
    for (const dep of Object.keys(deps ?? {})) {
      if (excluded.has(dep)) continue;
      try {
        validatePackageName(dep);
      } catch {
        continue;
      }
      const depDir = findInstalledPackageDir(pkgDir, dep);
      const depManifest = depDir && readManifestSync(depDir);
      if (depDir && depManifest && jsEntryPath(depDir, depManifest)) {
        includes.push(`${pkg} > ${dep}`);
      }
    }
  }
  return includes;
}

interface ServerTimers {
  poll?: ReturnType<typeof setInterval> | undefined;
  debounce?: ReturnType<typeof setTimeout> | undefined;
  reload?: ReturnType<typeof setTimeout> | undefined;
}

export interface KnarrVitePluginOptions {
  /** Log watcher setup details (default: false, or true when KNARR_VERBOSE=1). */
  verbose?: boolean;
}

export default function knarrPlugin(options: KnarrVitePluginOptions = {}): Plugin {
  const verbose = options.verbose ?? process.env.KNARR_VERBOSE === "1";
  /** Setup and bookkeeping details: only with verbose. User-facing events use console.log. */
  const debug = (msg: string) => {
    if (verbose) console.log(msg);
  };
  let knarrStateFile: string;
  let nodeModulesDir: string;
  let warnSink = (message: string) => {
    console.warn(`[knarr] ${message}`);
  };
  const readLinkedPackages = createLinkedPackagesReader((message) => {
    warnSink(message);
  });

  let loggedExclude = "";
  let prebundles = (_pkg: string): boolean => false;
  let configuredBuilds: LinkedBuilds | undefined;
  const liveTimers = new Set<ServerTimers>();
  const timersByEnvironment = new WeakMap<object, ServerTimers>();

  const clearTimers = (timers: ServerTimers) => {
    if (timers.poll) clearInterval(timers.poll);
    if (timers.debounce) clearTimeout(timers.debounce);
    if (timers.reload) clearTimeout(timers.reload);
    timers.poll = undefined;
    timers.debounce = undefined;
    timers.reload = undefined;
    liveTimers.delete(timers);
  };

  return {
    name: "vite-plugin-knarr",
    apply: "serve",

    // Exclude linked packages from pre-bundling so Vite serves them
    // directly from node_modules. This ensures fresh code after push.
    // Vite cannot serve CommonJS as it is, so CommonJS packages stay pre-bundled.
    config(config, { command }) {
      if (command !== "serve") return;

      const root = findConsumerRoot(config.root ?? process.cwd());
      const stateFile = join(root, ".knarr", "state.json");
      configuredBuilds = readLinkedPackages(stateFile);
      const linkedPackages = [...configuredBuilds.keys()];
      const existingExclude = config.optimizeDeps?.exclude ?? [];
      const existingInclude = config.optimizeDeps?.include ?? [];
      prebundles = (pkg) =>
        !existingExclude.includes(pkg) &&
        (includesPackage(existingInclude, pkg) || isCommonJsPackage(join(root, "node_modules", pkg)));

      const watch: WatchOptions = { ignored: [KNARR_DIR_EXCEPT_STATE] };
      const result: UserConfig = config.server?.watch === null ? {} : { server: { watch } };

      if (linkedPackages.length > 0) {
        // Merge with existing optimizeDeps.exclude
        const rawPackages = linkedPackages.filter((pkg) => !prebundles(pkg));
        const newExclude = [
          ...existingExclude,
          ...rawPackages.filter((pkg) => !existingExclude.includes(pkg)),
        ];

        const excludeList = newExclude.join(", ");
        if (excludeList !== loggedExclude) console.log(`[knarr] Excluding from pre-bundling: ${excludeList}`);
        loggedExclude = excludeList;

        const newInclude = linkedDependencyIncludes(join(root, "node_modules"), rawPackages).filter(
          (entry) => !existingInclude.includes(entry)
        );
        debug(`[knarr] Pre-bundling dependencies of linked packages: ${newInclude.join(", ") || "none"}`);
        result.optimizeDeps = { exclude: newExclude, include: newInclude };
        if (config.cacheDir !== undefined && rawPackages.length < linkedPackages.length) result.optimizeDeps.force = true;

        const ssrInlined = linkedPackages.filter((pkg) => isEsmPackage(join(root, "node_modules", pkg)));
        if (ssrInlined.length > 0) result.ssr = { noExternal: ssrInlined };
      }

      // WebContainers don't emit native filesystem events, so chokidar
      // never fires. Enable polling for file-watching to work.
      const isWebContainer = !!process.versions?.webcontainer;
      if (isWebContainer && !config.server?.watch?.usePolling) {
        watch.usePolling = true;
        watch.interval = 1000;
        console.log("[knarr] WebContainer detected, enabling filesystem polling");
      }

      return result;
    },

    configResolved(config) {
      warnSink = (message) => {
        config.logger.warn(`[knarr] ${message}`);
      };
      const consumerRoot = findConsumerRoot(config.root);
      nodeModulesDir = join(consumerRoot, "node_modules");
      knarrStateFile = normalize(join(consumerRoot, ".knarr", "state.json"));
      debug(`[knarr] Watching state file: ${knarrStateFile}`);
    },

    configureServer(server) {
      // Mutable set of watched packages - updated whenever state.json changes
      const watchedPackages = new Set<string>();
      let isRestarting = false;
      let pendingRestart = false;
      let lastBuilds = configuredBuilds ?? readLinkedPackages(knarrStateFile);

      const isPrebundled = (pkg: string) => !server.config.optimizeDeps.exclude?.includes(pkg);

      const timers: ServerTimers = {};
      liveTimers.add(timers);
      for (const environment of Object.values(server.environments ?? {})) {
        timersByEnvironment.set(environment, timers);
      }

      /** Re-read state.json and add watchers for any new linked packages */
      function syncPackageWatchers() {
        let added = false;
        for (const pkg of readLinkedPackages(knarrStateFile).keys()) {
          if (!watchedPackages.has(pkg)) {
            watchedPackages.add(pkg);
            added = true;
          }
        }

        if (added && watchedPackages.size > 0) {
          // Vite hardcodes **/node_modules/** in its ignored list: vitejs/vite#8619
          const escaped = [...watchedPackages]
            .sort((a, b) => b.length - a.length)
            .map(p => p.replace(/[/\\.*+?^${}()|[\]]/g, "\\$&"))
            .join("|");

          const previous = server.watcher.options.ignored;
          const kept = (Array.isArray(previous) ? previous : previous === undefined ? [] : [previous])
            .filter((entry) => {
              if (typeof entry === "string") return !entry.includes("node_modules");
              if (entry instanceof RegExp) return !entry.source.includes("node_modules");
              return true;
            });

          server.watcher.options = {
            ...server.watcher.options,
            ignored: [...kept, new RegExp(`node_modules\\/(?!(?:${escaped})(?:\\/|$)).*`)],
          };
          // Force chokidar to recompute its ignored filter.
          // Chokidar lazily caches the result of its `_userIgnored` function;
          // clearing it forces re-evaluation with the updated `ignored` list.
          // Workaround for vitejs/vite#8619. Fragile - breaks if chokidar
          // renames this internal field.
          (server.watcher as unknown as { _userIgnored?: unknown })._userIgnored = undefined;

          // Now add() calls actually register with chokidar
          for (const pkg of watchedPackages) {
            const pkgPath = join(nodeModulesDir, pkg);
            server.watcher.add(pkgPath);
            debug(`[knarr] Added watcher for package: ${pkgPath}`);
          }
        }
      }

      /** Restart the dev server to pick up changes */
      async function restartServer(source: string) {
        if (isRestarting) {
          pendingRestart = true;
          debug(`[knarr] Restart already in progress, queued: ${source}`);
          return;
        }
        isRestarting = true;

        syncPackageWatchers();

        console.log(`[knarr] ${source}, restarting server...`);

        try {
          await server.restart(true);
        } catch (err) {
          // Never let a failed restart become an unhandled rejection: Node would
          // terminate the developer's dev server.
          console.error(`[knarr] Dev server restart failed: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          isRestarting = false;
          if (pendingRestart) {
            pendingRestart = false;
            await restartServer("Queued change detected");
          }
        }
      }

      /** Debounced restart for state.json changes (new packages linked) */
      function scheduleRestart(source: string) {
        if (timers.debounce) return;  // already scheduled, don't reset
        timers.debounce = setTimeout(() => {
          timers.debounce = undefined;
          void restartServer(source); // handles its own errors
        }, 1500);
      }

      function scheduleReload() {
        if (timers.reload) clearTimeout(timers.reload);
        timers.reload = setTimeout(() => {
          timers.reload = undefined;
          if ([...watchedPackages].some((pkg) => !isPrebundled(pkg) && prebundles(pkg))) {
            scheduleRestart("Linked package is CommonJS now");
            return;
          }
          invalidateLinkedModules();
          console.log("[knarr] Linked package updated, reloading");
          server.hot.send({ type: "full-reload", path: "*" });
        }, 200);
      }

      function linkedPackageDirs(): string[] {
        return [...watchedPackages].flatMap((pkg) => {
          const linkPath = join(nodeModulesDir, pkg);
          return [linkPath, realpathOrSelf(linkPath)].map((dir) => `${normalizePath(dir)}/`);
        });
      }

      function invalidateLinkedModules() {
        const dirs = linkedPackageDirs();
        const seen = new Set<ModuleNode>();
        const timestamp = Date.now();
        for (const [file, mods] of server.moduleGraph.fileToModulesMap) {
          const normalizedFile = normalizePath(file);
          if (!dirs.some((dir) => normalizedFile.startsWith(dir))) continue;
          for (const mod of mods) {
            server.moduleGraph.invalidateModule(mod, seen, timestamp, true);
            for (const importer of mod.importers) server.moduleGraph.invalidateModule(importer, seen, timestamp, true);
          }
        }
      }

      server.watcher.add(knarrStateFile);
      debug(`[knarr] Added watcher for: ${knarrStateFile}`);

      // Initial sync
      syncPackageWatchers();

      // Watch for changes to state.json and linked package files.
      // state.json with new package → server.restart() (config needs re-eval).
      // Linked package file change → invalidate module graph + full-reload
      // (server.restart() drops the HMR WebSocket and doesn't reliably
      // trigger a browser reload).
      function onWatchedPathEvent(changedPath: string) {
        const normalizedChanged = normalize(changedPath);

        if (normalizedChanged === knarrStateFile) {
          onStateEvent();
          return;
        }

        const changed = [...watchedPackages].find((pkg) =>
          normalizedChanged.startsWith(join(nodeModulesDir, pkg, "/"))
        );
        if (changed !== undefined) onPackageChange(changed);
      }

      function onStateEvent() {
        const builds = readLinkedPackages(knarrStateFile);
        const pushed = [...builds.keys()].filter((pkg) => builds.get(pkg) !== lastBuilds.get(pkg));
        lastBuilds = builds;
        if (pushed.some((pkg) => !watchedPackages.has(pkg))) {
          scheduleRestart("New package linked");
          return;
        }
        for (const pkg of pushed) onPackageChange(pkg);
      }

      function onPackageChange(pkg: string) {
        if (isPrebundled(pkg)) {
          scheduleRestart(`Pre-bundled linked package ${pkg} updated`);
        } else {
          scheduleReload();
        }
      }

      server.watcher.on("change", onWatchedPathEvent);
      server.watcher.on("add", onWatchedPathEvent);

      // chokidar can miss a file whose directory did not exist when it was
      // added (the first knarr add), and WebContainers emit no events.
      timers.poll = setInterval(onStateEvent, 1000);
      timers.poll.unref();

      // Windows reports EBUSY while another process replaces a watched file,
      // and an unhandled "error" event ends the dev server.
      server.watcher.on("error", (error) => {
        server.config.logger.error(`[knarr] File watcher: ${error instanceof Error ? error.message : String(error)}`);
      });
    },

    closeBundle() {
      const timers = timersByEnvironment.get(this.environment);
      if (timers) {
        clearTimers(timers);
        return;
      }
      for (const live of [...liveTimers]) clearTimers(live);
    },
  };
}
