import { join, normalize } from "node:path";
import { readFileSync } from "node:fs";
import { createLinkedPackagesReader } from "./utils/plugin-state.js";

// Loose interfaces to avoid importing webpack or rspack
interface Compiler {
  options: {
    snapshot?: {
      managedPaths?: (string | RegExp)[];
    };
    context?: string;
  };
  getInfrastructureLogger(name: string): { warn(message: string): void };
  hooks: {
    afterEnvironment: { tap(name: string, fn: () => void): void };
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

function managedNodeModulesPattern(linkedPackages: ReadonlySet<string>): string {
  const escaped = [...linkedPackages]
    .sort((a, b) => b.length - a.length)
    .map((p) => p.replace(/[\\.*+?^${}()|[\]]/g, "\\$&").replace(/\//g, "[\\\\/]"))
    .join("|");

  return String.raw`^(?<managedDirectory>.+?[\\/]node_modules[\\/])(?!(?:${escaped})(?:[\\/]|$))`;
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
    let lastStateContent = "";

    const watchedPackages = new Set<string>();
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
      for (const pkg of readLinkedPackages(stateFile)) {
        if (!watchedPackages.has(pkg)) {
          watchedPackages.add(pkg);
          changed = true;
        }
      }
      return changed;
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
    });

    // Start watching state.json and linked package dirs
    compiler.hooks.watchRun.tapPromise(
      "KnarrWebpackPlugin",
      async () => {
        if (watcher) return;

        const usePolling = !!process.versions?.webcontainer;

        if (usePolling) {
          // WebContainer polling fallback
          try {
            lastStateContent = readFileSync(stateFile, "utf-8");
          } catch {
            // state.json doesn't exist yet
          }

          pollTimer = setInterval(() => {
            try {
              const content = readFileSync(stateFile, "utf-8");
              if (lastStateContent && content !== lastStateContent) {
                lastStateContent = content;
                syncPackages();
                invalidate();
              }
              if (!lastStateContent) lastStateContent = content;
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

        chokidarWatcher.on("change", (changedPath) => {
          const normalized = normalize(changedPath);
          if (normalized === stateFile) {
            const changed = syncPackages();
            if (changed && !chokidarClosed) {
              // New packages linked — add their dirs to the watcher
              for (const pkg of watchedPackages) {
                chokidarWatcher.add(join(nodeModulesDir, pkg));
              }
            }
          }
          invalidate();
        });

        chokidarWatcher.on("add", () => invalidate());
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
