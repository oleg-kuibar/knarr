import { readdir, stat } from "node:fs/promises";
import { platform, release } from "node:os";
import { join } from "node:path";
import { consola } from "../utils/console.js";
import { ringBell } from "../utils/bell.js";
import { killProcessTree, spawnShell } from "../utils/shell.js";
import type { WatchOptions } from "../types.js";

interface PollingEnvironment {
  platform: string;
  release: string;
  webcontainer: boolean;
}

const IGNORED_DIRS = new Set(["node_modules", ".git", ".knarr"]);

const GLOB_CHARS = /[*?[\]{}]/;

/**
 * chokidar 6 dropped glob support, and `package.json#files` entries are globs,
 * so reduce a pattern to the deepest directory above its first glob segment.
 */
function toWatchableDir(pattern: string): string {
  const segments = pattern.split(/[/\\]/);
  const globAt = segments.findIndex((segment) => GLOB_CHARS.test(segment));
  if (globAt === -1) return pattern;
  return segments.slice(0, globAt).join("/") || ".";
}

export function shouldUsePolling(
  watchDir: string,
  env: PollingEnvironment = {
    platform: platform(),
    release: release(),
    webcontainer: !!process.versions?.webcontainer,
  }
): boolean {
  if (env.webcontainer) return true;
  return (
    env.platform === "linux" &&
    /microsoft|wsl/i.test(env.release) &&
    /^\/mnt\/[a-z](?:\/|$)/i.test(watchDir)
  );
}

/** Recursively walk a directory, collecting file paths and their mtimeMs. */
async function walkDir(
  dir: string,
  snapshot: Map<string, number>
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // directory may have been removed
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDir(fullPath, snapshot);
    } else {
      try {
        const st = await stat(fullPath);
        snapshot.set(fullPath, st.mtimeMs);
      } catch {
        // file may have been removed between readdir and stat
      }
    }
  }
}

/** Build a snapshot of mtimeMs for all files under the given paths. */
async function buildSnapshot(
  watchPaths: string[]
): Promise<Map<string, number>> {
  const snapshot = new Map<string, number>();
  for (const p of watchPaths) {
    try {
      const st = await stat(p);
      if (st.isDirectory()) {
        await walkDir(p, snapshot);
      } else {
        snapshot.set(p, st.mtimeMs);
      }
    } catch {
      // path may not exist yet
    }
  }
  return snapshot;
}

/**
 * Start watching a directory for changes and trigger a callback.
 *
 * Uses a "debounce effects, not detection" strategy (inspired by Vite):
 * - File changes are detected immediately
 * - The push callback is coalesced: rapid changes within `debounceMs` are batched
 * - If a push is already running when new changes arrive, a re-push is queued
 *   so the final state is always pushed
 */
export async function startWatcher(
  watchDir: string,
  options: WatchOptions,
  onChange: () => Promise<void>
): Promise<{ close: () => Promise<void> }> {
  const { watch } = await import("chokidar");

  // Default to source directories only; dist is added by resolveWatchConfig when no build command
  const patterns = options.patterns ?? ["src", "lib"];
  const watchTargets = [...new Set(patterns.map(toWatchableDir))];
  const watchPaths = watchTargets.map((p) =>
    p.startsWith("/") || p.includes(":") ? p : `${watchDir}/${p}`
  );

  const prefix = options.label ? `${options.label}: ` : "";
  const debounceMs = options.debounce ?? 500;
  const cooldownMs = options.cooldown ?? 500;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let running = false;
  let lastBuildEndTime = 0;
  let cycle = 0;
  let lastSuccessfulPush: Date | null = null;
  let hasPendingChanges = false;
  let build: Build | null = null;

  const doBuild = async () => {
    if (closed || running) return;

    // Check cooldown — reschedule instead of silently dropping
    const timeSinceLastBuild = Date.now() - lastBuildEndTime;
    if (lastBuildEndTime > 0 && timeSinceLastBuild < cooldownMs) {
      const remaining = cooldownMs - timeSinceLastBuild;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void doBuild(); // doBuild catches and logs its own errors
      }, remaining);
      return;
    }

    running = true;
    hasPendingChanges = false;
    cycle++;

    try {
      consola.info(`${prefix}Change cycle #${cycle} started`);
      if (options.buildCmd) {
        build = startBuild(options.buildCmd, watchDir, options.label);
        const success = await build.succeeded;
        if (closed) return;
        if (!success) {
          // The initial push happens before the watcher starts, so only
          // pushes made by this watcher are known here.
          consola.warn(
            prefix + "Build failed (see output above), skipping push. Consumers keep the last pushed build" +
              (lastSuccessfulPush ? ` (${lastSuccessfulPush.toLocaleTimeString()})` : "") +
              ". Fix the error and save to retry."
          );
          if (options.notify) ringBell(true);
          return;
        }
      }
      await onChange();
      lastSuccessfulPush = new Date();
      if (options.notify) ringBell(true);
    } catch (err) {
      consola.error(`${prefix}Push failed: ${err instanceof Error ? err.message : String(err)}`);
      if (options.notify) ringBell(true);
    } finally {
      running = false;
      lastBuildEndTime = Date.now();

      // Drain pending changes: if file events arrived while we were building,
      // schedule a new build after cooldown so those changes aren't silently dropped.
      if (hasPendingChanges && !closed) {
        hasPendingChanges = false;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void doBuild(); // doBuild catches and logs its own errors
        }, cooldownMs);
      }
    }
  };

  const onFileEvent = (_path: string) => {
    if (closed) return;

    // Ignore events while a build is running
    if (running) {
      hasPendingChanges = true;
      return;
    }

    // During cooldown: schedule a build for when cooldown expires.
    // Reset the timer on each event to properly coalesce rapid changes.
    const timeSinceLastBuild = Date.now() - lastBuildEndTime;
    if (lastBuildEndTime > 0 && timeSinceLastBuild < cooldownMs) {
      if (debounceTimer) clearTimeout(debounceTimer);
      const remainingCooldown = cooldownMs - timeSinceLastBuild;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void doBuild(); // doBuild catches and logs its own errors
      }, remainingCooldown + debounceMs);
      return;
    }

    // Debounce: reset timer on each event
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }

    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void doBuild(); // doBuild catches and logs its own errors
    }, debounceMs);
  };

  // Auto-enable awaitWriteFinish when watching output dirs directly (no build command).
  // Disabled when a build command manages the pipeline (build finishes before push).
  const awfOption = options.buildCmd
    ? false
    : { stabilityThreshold: 200, pollInterval: 50 };

  // WebContainers and WSL Windows mounts can miss native fs events.
  const usePolling = shouldUsePolling(watchDir);

  const watcher = watch(watchPaths, {
    ignoreInitial: true,
    ignored: [
      /[/\\]node_modules[/\\]/,
      /[/\\]\.git[/\\]/,
      /[/\\]\.knarr[/\\]/,
    ],
    awaitWriteFinish: awfOption,
    backend: usePolling ? "polling" : "auto",
    ...(usePolling && { pollingInterval: 1000 }),
  });

  watcher.on("change", onFileEvent);
  watcher.on("add", onFileEvent);
  watcher.on("unlink", onFileEvent);
  watcher.on("error", (err) => {
    consola.error(`${prefix}Watcher error: ${err instanceof Error ? err.message : String(err)}`);
  });

  // Manual stat-based polling fallback for WebContainers where chokidar's
  // fs.watchFile() can silently fail (callbacks never fire, no errors thrown).
  // Runs alongside chokidar — the debounce mechanism coalesces duplicate events.
  let pollInterval: ReturnType<typeof setInterval> | null = null;
  if (usePolling) {
    let lastSnapshot = await buildSnapshot(watchPaths);
    // Never rejects: every error inside is caught below.
    const poll = async (): Promise<void> => {
      if (closed) return;
      try {
        const current = await buildSnapshot(watchPaths);

        // Detect changed or added files
        for (const [path, mtime] of current) {
          const prev = lastSnapshot.get(path);
          if (prev === undefined || prev !== mtime) {
            onFileEvent(path);
            break; // one trigger is enough — debounce handles the rest
          }
        }

        // Detect removed files
        if (!closed) {
          for (const path of lastSnapshot.keys()) {
            if (!current.has(path)) {
              onFileEvent(path);
              break;
            }
          }
        }

        lastSnapshot = current;
      } catch {
        // Ignore transient errors during polling
      }
    };
    pollInterval = setInterval(() => void poll(), 1000);
  }

  const watcherHandle = {
    close: async () => {
      closed = true;
      if (pollInterval) clearInterval(pollInterval);
      if (debounceTimer) clearTimeout(debounceTimer);
      await build?.stop();
      await watcher.close();
    },
  };

  consola.info(`${prefix}Watching for changes in: ${watchTargets.join(", ")}`);

  return watcherHandle;
}

/**
 * Run a build command and return true if it succeeds.
 */
export function runBuildCommand(cmd: string, cwd: string, label?: string): Promise<boolean> {
  return startBuild(cmd, cwd, label).succeeded;
}

export interface Build {
  succeeded: Promise<boolean>;
  /** Kill the build and everything it spawned. Does nothing once it has ended. */
  stop: () => Promise<void>;
}

export function startBuild(cmd: string, cwd: string, label?: string): Build {
  const prefix = label ? `${label}: ` : "";
  consola.start(`${prefix}Running: ${cmd}`);
  const child = spawnShell(cmd, {
    cwd,
    stdio: "inherit",
  });
  let state: "running" | "stopped" | "ended" = "running";

  const succeeded = new Promise<boolean>((resolve) => {
    child.on("close", (code) => {
      if (state === "running") {
        if (code === 0) consola.success(`${prefix}Build succeeded`);
        else consola.error(`${prefix}Build failed with code ${code}`);
      }
      resolve(state === "running" && code === 0);
      state = "ended";
    });

    child.on("error", (err) => {
      if (state === "running") consola.error(`${prefix}Build error: ${err.message}`);
      resolve(false);
      state = "ended";
    });
  });

  return {
    succeeded,
    stop: async () => {
      if (state !== "running") return;
      state = "stopped";
      await killProcessTree(child);
    },
  };
}
