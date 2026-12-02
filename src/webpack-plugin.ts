import { join, normalize } from "node:path";
import { readFileSync } from "node:fs";
import { createLinkedPackagesReader, readStateContent } from "./utils/plugin-state.js";

// Loose interfaces to avoid importing webpack or rspack
interface WatchOptions {
  ignored?: unknown;
}

interface Compiler {
  rspack?: unknown;
  watch?(watchOptions: WatchOptions, handler: never): unknown;
  options: {
    snapshot?: {
      managedPaths?: (string | RegExp)[];
    };
    module?: { unsafeCache?: unknown };
    cache?: unknown;
    context?: string;
  };
  getInfrastructureLogger(name: string): { warn(message: string): void };
  webpack?: {
    NormalModule?: {
      getCompilationHooks?(compilation: Compilation): NormalModuleCompilationHooks;
    };
  };
  hooks: {
    afterEnvironment: { tap(name: string, fn: () => void): void };
    thisCompilation?: { tap(name: string, fn: (compilation: Compilation) => void): void };
    watchRun: { tapPromise(name: string, fn: (compiler: Compiler) => Promise<void>): void };
    afterCompile: { tapPromise(name: string, fn: (compilation: Compilation) => Promise<void>): void };
    watchClose: { tap(name: string, fn: () => void): void };
  };
  watching?: {
    invalidate(cb?: () => void): void;
  };
}

interface Compilation {
  contextDependencies: { add(item: string): unknown };
}

interface NormalModuleCompilationHooks {
  needBuild?: {
    tapAsync(
      name: string,
      fn: (
        module: { resource?: string },
        context: unknown,
        callback: (error: null, needBuild?: true) => void,
      ) => void,
    ): void;
  };
}

function packageAlternation(packages: ReadonlySet<string>): string {
  return [...packages]
    .sort((a, b) => b.length - a.length)
    .map((p) => p.replace(/[\\.*+?^${}()|[\]]/g, "\\$&").replace(/\//g, "[\\\\/]"))
    .join("|");
}

function managedNodeModulesPattern(linkedPackages: ReadonlySet<string>): string {
  return String.raw`^(?<managedDirectory>.+?[\\/]node_modules[\\/])(?!(?:${packageAlternation(linkedPackages)})(?:[\\/]|$))`;
}

function filesInPackagesPattern(packages: ReadonlySet<string>): RegExp {
  return new RegExp(String.raw`[\\/]node_modules[\\/](?:${packageAlternation(packages)})(?:[\\/]|$)`);
}

const GIT_DIRECTORY = /[\\/]\.git[\\/]/;
const NODE_MODULES_DIRECTORY = /[\\/]node_modules[\\/]/;

function linkedFileMatcher(linkedPackages: ReadonlySet<string>): (path: string) => boolean {
  let linkedCount = -1;
  let linkedFile = filesInPackagesPattern(linkedPackages);
  return (path) => {
    if (linkedPackages.size === 0) return false;
    if (linkedCount !== linkedPackages.size) {
      linkedCount = linkedPackages.size;
      linkedFile = filesInPackagesPattern(linkedPackages);
    }
    return linkedFile.test(path);
  };
}

function ignoredExceptLinked(isLinkedFile: (path: string) => boolean): (path: string) => boolean {
  return (path) => GIT_DIRECTORY.test(path) || (NODE_MODULES_DIRECTORY.test(path) && !isLinkedFile(path));
}

interface WebpackModule {
  nameForCondition(): string | null;
}

type UnsafeCachePredicate = (module: WebpackModule) => unknown;

function isUnsafeCachePredicate(unsafeCache: unknown): unsafeCache is UnsafeCachePredicate {
  return typeof unsafeCache === "function";
}

function unsafeCacheExceptLinked(
  unsafeCache: unknown,
  isLinkedFile: (path: string) => boolean,
): UnsafeCachePredicate {
  return (module) => {
    const file = module.nameForCondition();
    if (file !== null && isLinkedFile(file)) return false;
    return isUnsafeCachePredicate(unsafeCache) ? unsafeCache(module) : true;
  };
}

interface PersistentCache {
  type: "persistent";
  version?: string;
}

function isPersistentCache(cache: unknown): cache is PersistentCache {
  return typeof cache === "object" && cache !== null && "type" in cache && cache.type === "persistent";
}

class LinkedAwareManagedPaths extends RegExp {
  readonly #linkedPackages: ReadonlySet<string>;
  #matcher: RegExp;
  #linkedCount: number;

  constructor(linkedPackages: ReadonlySet<string>) {
    const pattern = managedNodeModulesPattern(linkedPackages);
    super(pattern);
    this.#linkedPackages = linkedPackages;
    this.#linkedCount = linkedPackages.size;
    this.#matcher = new RegExp(pattern);
  }

  override exec(path: string): RegExpExecArray | null {
    if (this.#linkedCount !== this.#linkedPackages.size) {
      this.#linkedCount = this.#linkedPackages.size;
      this.#matcher = new RegExp(managedNodeModulesPattern(this.#linkedPackages));
    }
    return this.#matcher.exec(path);
  }
}

export interface KnarrWebpackPluginOptions {
  /** Project root (default: compiler.options.context or cwd) */
  root?: string;
}

/**
 * Webpack/rspack plugin for knarr.
 *
 * - Excludes linked packages from webpack's snapshot cache (managedPaths)
 * - Watches .knarr/state.json and linked package directories
 * - Invalidates the compiler on changes to trigger a rebuild
 * - Works with webpack 5 and rspack (uses loose typing, no webpack import)
 */
export class KnarrWebpackPlugin {
  private options: KnarrWebpackPluginOptions;

  constructor(options: KnarrWebpackPluginOptions = {}) {
    this.options = options;
  }

  apply(compiler: Compiler): void {
    const root = this.options.root ?? compiler.options.context ?? process.cwd();
    const stateFile = normalize(join(root, ".knarr", "state.json"));
    const nodeModulesDir = join(root, "node_modules");

    let watcher: { close: () => Promise<void> } | null = null;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let lastStateContent: string | null = null;

    const watchedPackages = new Set<string>();
    const isLinkedFile = linkedFileMatcher(watchedPackages);
    const linkedSinceLastCompile = new Set<string>();
    const readLinkedPackages = createLinkedPackagesReader((message) => {
      compiler.getInfrastructureLogger("knarr").warn(message);
    });

    const invalidate = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (compiler.watching) {
          compiler.watching.invalidate();
        }
      }, 200);
    };

    const syncPackages = () => {
      let changed = false;
      for (const pkg of readLinkedPackages(stateFile).keys()) {
        if (!watchedPackages.has(pkg)) {
          watchedPackages.add(pkg);
          linkedSinceLastCompile.add(pkg);
          changed = true;
        }
      }
      return changed;
    };

    const rebuildLateLinkedModules = (compilation: Compilation) => {
      const lateLinked = new Set(linkedSinceLastCompile);
      linkedSinceLastCompile.clear();
      if (lateLinked.size === 0) return;

      const hooks = compiler.webpack?.NormalModule?.getCompilationHooks?.(compilation);
      if (!hooks?.needBuild) return;

      const lateLinkedFile = filesInPackagesPattern(lateLinked);
      hooks.needBuild.tapAsync("KnarrWebpackPlugin", (module, _context, callback) => {
        const resource = module.resource;
        callback(null, resource !== undefined && lateLinkedFile.test(resource) ? true : undefined);
      });
    };

    // Exclude linked packages from webpack's snapshot managedPaths
    // so webpack doesn't cache them as immutable node_modules
    compiler.hooks.afterEnvironment.tap("KnarrWebpackPlugin", () => {
      syncPackages();

      const snapshot = compiler.options.snapshot ??= {};
      const managedPaths = snapshot.managedPaths ??= [];

      // Replace any broad node_modules matcher with our more specific one
      const filtered = managedPaths.filter((p) => {
        if (typeof p === "string") return !p.includes("node_modules");
        return !p.source?.includes("node_modules");
      });
      filtered.push(new LinkedAwareManagedPaths(watchedPackages));
      snapshot.managedPaths = filtered;

      const { module, cache } = compiler.options;
      if (compiler.rspack === undefined) {
        // module.unsafeCache reuses the file a node_modules import resolved to without resolving it
        // again, so a push that changes a package's entry file would not reach its importers.
        if (module?.unsafeCache) module.unsafeCache = unsafeCacheExceptLinked(module.unsafeCache, isLinkedFile);
      } else if (isPersistentCache(cache) && watchedPackages.size > 0) {
        // rspack reuses modules it cached while a package was still managed, so a cache from before
        // the link must not be read.
        cache.version = [cache.version ?? "", "knarr", ...[...watchedPackages].sort()].join(" ");
      }
    });

    // rspack's Watching sets watchOptions.ignored to /[\\/](?:\.git|node_modules)[\\/]/ when it is
    // undefined, so its watcher never sees a push, and invalidate() without changed files reuses
    // the cached modules. webpack ignores nothing by default and needs no change.
    const watch = compiler.watch?.bind(compiler);
    if (compiler.rspack !== undefined && watch) {
      const ignored = ignoredExceptLinked(isLinkedFile);
      compiler.watch = (watchOptions, handler) =>
        watch(watchOptions.ignored === undefined ? { ...watchOptions, ignored } : watchOptions, handler);
    }

    compiler.hooks.thisCompilation?.tap("KnarrWebpackPlugin", rebuildLateLinkedModules);

    // Start watching state.json and linked package dirs
    compiler.hooks.watchRun.tapPromise(
      "KnarrWebpackPlugin",
      async () => {
        if (watcher) return;

        const usePolling = !!process.versions?.webcontainer;

        if (usePolling) {
          // WebContainer polling fallback
          lastStateContent = readStateContent(stateFile);

          pollTimer = setInterval(() => {
            try {
              const content = readFileSync(stateFile, "utf-8");
              if (content !== lastStateContent) {
                lastStateContent = content;
                syncPackages();
                invalidate();
              }
            } catch {
              // state.json doesn't exist yet
            }
          }, 1000);
        }

        const { watch } = await import("chokidar");
        const watchPaths = [stateFile];
        for (const pkg of watchedPackages) {
          watchPaths.push(join(nodeModulesDir, pkg));
        }

        const chokidarWatcher = watch(watchPaths, {
          ignoreInitial: true,
          ignored: [/[/\\]\.git[/\\]/],
          backend: usePolling ? "polling" : "auto",
          ...(usePolling && { pollingInterval: 1000 }),
        });
        // chokidar 6 throws on add() once close() has started.
        let chokidarClosed = false;

        const onStateOrPackageEvent = (changedPath: string) => {
          if (normalize(changedPath) === stateFile && syncPackages() && !chokidarClosed) {
            for (const pkg of watchedPackages) {
              chokidarWatcher.add(join(nodeModulesDir, pkg));
            }
          }
          invalidate();
        };

        chokidarWatcher.on("change", onStateOrPackageEvent);
        chokidarWatcher.on("add", onStateOrPackageEvent);
        chokidarWatcher.on("unlink", () => invalidate());

        watcher = {
          close: () => {
            chokidarClosed = true;
            return chokidarWatcher.close();
          },
        };
      }
    );

    // Add linked package directories as context dependencies so webpack
    // watches them for changes (belt-and-suspenders with chokidar)
    compiler.hooks.afterCompile.tapPromise(
      "KnarrWebpackPlugin",
      (compilation) => {
        for (const pkg of watchedPackages) {
          compilation.contextDependencies.add(join(nodeModulesDir, pkg));
        }
        return Promise.resolve();
      }
    );

    // Cleanup on watch close
    compiler.hooks.watchClose.tap("KnarrWebpackPlugin", () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (watcher) {
        watcher.close().catch(() => { /* already closing; nothing to report */ });
        watcher = null;
      }
    });
  }
}

export default KnarrWebpackPlugin;
