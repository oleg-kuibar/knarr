import { consola } from "../utils/console.js";
import { verbose } from "../utils/logger.js";
import { loadKnarrConfig } from "../utils/config.js";
import { doPush, resolveWatchConfig } from "./push-engine.js";
import type { PushSummary, WatchArgs, PushOptions } from "./push-engine.js";

type PackageState = "idle" | "building" | "queued";

interface PackageEntry {
  dir: string;
  buildCmd?: string;
  state: PackageState;
  watcher: { close: () => Promise<void> };
}

/**
 * Orchestrates watch mode for all workspace packages with optional
 * cascading rebuilds. When a package is pushed, its transitive dependents
 * in the workspace are rebuilt and pushed once each, in topological order.
 *
 * State machine per package prevents infinite loops:
 *   idle → building → idle (normal)
 *   building + trigger → queued → building (coalesced)
 *   queued + trigger → queued (no-op)
 */
export class WatchOrchestrator {
  private packages = new Map<string, PackageEntry>();
  private dependents = new Map<string, Set<string>>();
  private order: string[] = [];
  private cascade: boolean;
  private pushOptions: PushOptions = {};

  constructor(cascade: boolean) {
    this.cascade = cascade;
  }

  async start(
    startDir: string,
    args: WatchArgs,
    pushOptions: PushOptions
  ): Promise<void> {
    this.pushOptions = pushOptions;

    const {
      buildWorkspaceGraph,
      buildReverseAdjacency,
      filterPublishableWorkspaceGraph,
    } = await import(
      "../utils/workspace.js"
    );
    const { topoSort } = await import("../utils/topo-sort.js");
    const { startWatcher } = await import("./watcher.js");

    const discovered = await buildWorkspaceGraph(startDir);
    const graph = filterPublishableWorkspaceGraph(discovered);
    if (graph.packages.length === 0) {
      consola.warn("No publishable workspace packages found");
      return;
    }
    const privateCount = discovered.packages.length - graph.packages.length;
    if (privateCount > 0) {
      consola.info(`Skipping ${privateCount} private workspace package(s)`);
    }

    const ordered = topoSort(graph.adjacency);

    if (this.cascade) {
      this.order = ordered;
      this.dependents = buildReverseAdjacency(graph.adjacency);
      consola.info("Cascade mode enabled");
    }

    const nameToDir = new Map(graph.packages.map((p) => [p.name, p.dir]));

    for (const name of ordered) {
      const dir = nameToDir.get(name);
      if (!dir) continue;

      const config = await loadKnarrConfig(dir);
      const { buildCmd, patterns } = await resolveWatchConfig(dir, args, config, name);
      const notify = args.notify ?? config.notify ?? false;

      const wrappedOnChange = async () => {
        await this.runExclusive(name, async () => {
          const summary = await doPush(dir, pushOptions);
          assertPushSucceeded(summary, name);
          await this.onPackagePushed(name);
          return true;
        });
      };

      const parseMs = (v: string | undefined) => {
        if (!v) return undefined;
        const n = parseInt(v, 10);
        return Number.isFinite(n) ? n : undefined;
      };

      const entry: PackageEntry = {
        dir,
        buildCmd,
        state: "idle",
        watcher: { close: async () => {} },
      };
      this.packages.set(name, entry);

      const watcher = await startWatcher(
        dir,
        {
          patterns,
          buildCmd,
          debounce: parseMs(args.debounce) ?? config.debounce,
          cooldown: parseMs(args.cooldown) ?? config.cooldown,
          notify,
          label: name,
        },
        wrappedOnChange
      );

      entry.watcher = watcher;
    }

    consola.info(`Watching ${this.packages.size} workspace packages`);

    await new Promise<void>((resolve) => {
      // Always resolve: a failing close() must not leave Ctrl+C hanging.
      const cleanup = () => {
        consola.info("Stopping watchers...");
        this.close()
          .catch((err: unknown) => {
            consola.warn(`Watchers did not close cleanly: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(resolve);
      };
      process.once("SIGINT", cleanup);
      process.once("SIGTERM", cleanup);
    });
  }

  private async onPackagePushed(name: string): Promise<void> {
    if (!this.cascade) return;

    const affected = this.transitiveDependents(name);
    if (affected.length === 0) return;

    consola.info(`${name} changed, rebuilding dependents: ${affected.join(", ")}`);

    const blocked = new Set<string>();
    for (const dependent of affected) {
      if (!blocked.has(dependent) && await this.requestRebuild(dependent, false)) continue;
      for (const next of this.dependents.get(dependent) ?? []) blocked.add(next);
    }
  }

  private transitiveDependents(name: string): string[] {
    const reached = new Set<string>();
    const visit = (node: string): void => {
      for (const dependent of this.dependents.get(node) ?? []) {
        if (reached.has(dependent)) continue;
        reached.add(dependent);
        visit(dependent);
      }
    };
    visit(name);
    return this.order.filter((node) => reached.has(node));
  }

  private async runExclusive(
    name: string,
    task: (entry: PackageEntry) => Promise<boolean>
  ): Promise<boolean> {
    const entry = this.packages.get(name);
    if (!entry) return false;

    if (entry.state === "queued") {
      verbose(`[cascade] ${name} already queued, skipping`);
      return false;
    }

    if (entry.state === "building") {
      verbose(`[cascade] ${name} is building, marking as queued`);
      entry.state = "queued";
      return false;
    }

    // idle → building
    entry.state = "building";

    try {
      return await task(entry);
    } finally {
      // State may have been set to "queued" by a concurrent request while the
      // async build/push was in progress — check before resetting.
      const wasQueued = (entry.state as PackageState) === "queued";
      entry.state = "idle";

      if (wasQueued) {
        await this.requestRebuild(name, true);
      }
    }
  }

  private async requestRebuild(name: string, cascade: boolean): Promise<boolean> {
    try {
      return await this.runExclusive(name, async (entry) => {
        verbose(`[cascade] Rebuilding ${name}`);

        if (entry.buildCmd) {
          const { runBuildCommand } = await import("./watcher.js");
          const success = await runBuildCommand(entry.buildCmd, entry.dir, name);
          if (!success) {
            consola.warn(`[cascade] Build failed for ${name}, skipping dependents`);
            return false;
          }
        }

        const summary = await doPush(entry.dir, this.pushOptions);
        assertPushSucceeded(summary, name);
        if (cascade) await this.onPackagePushed(name);
        return true;
      });
    } catch (err) {
      consola.warn(
        `[cascade] Push failed for ${name}: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.packages.values()].map((p) => p.watcher.close())
    );
    this.packages.clear();
  }
}

function assertPushSucceeded(summary: PushSummary, packageName: string): void {
  if (summary.failedConsumerCount === 0) return;
  throw new Error(
    `Push for ${packageName} failed for ${summary.failedConsumerCount} consumer(s)`
  );
}
