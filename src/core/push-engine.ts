import { join } from "node:path";
import pLimit from "../utils/concurrency.js";
import { publish } from "./publisher.js";
import { getStoreEntry } from "./store.js";
import { inject, refreshBackupFromInstall } from "./injector.js";
import {
  addLink,
  readConsumersRegistrySafe,
  readConsumerState,
  unreliableStateMessage,
  withLinkLock,
} from "./tracker.js";
import { detectBuildCommand } from "../utils/build-detect.js";
import { writeRestoreScript } from "../utils/init-helpers.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { loadKnarrConfig } from "../utils/config.js";
import type { KnarrConfig } from "../utils/config.js";
import { Timer } from "../utils/timer.js";
import { output } from "../utils/output.js";
import { errorWithSuggestion } from "../utils/errors.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { recordMutation } from "../utils/dry-run.js";
import { consola } from "../utils/console.js";
import { PrivatePackageError, UserError } from "../utils/user-error.js";
import type { ConsumerStateRead, LinkEntry, StoreEntry } from "../types.js";
import { isJsonObject, readJsonObject, stringField } from "../utils/json.js";
import type { JsonObject } from "../utils/json.js";
import type { PreflightMode } from "../utils/preflight.js";

const consumerLimit = pLimit(4);

export interface PushOptions {
  runScripts?: boolean;
  /** Force copy all files, bypassing hash comparison */
  force?: boolean;
  /** Max historical builds to keep per package */
  historyLimit?: number;
  emitOutput?: boolean;
  /** Pre-flight checks before anything is written: "enforce" rejects on an error, "report" logs. Omitted runs none. */
  preflight?: PreflightMode;
}

export interface PushConsumerResult {
  consumerPath: string;
  status: "updated" | "failed" | "skipped";
  copied: number;
  removed: number;
  skipped: number;
  binLinkCount: number;
  cacheInvalidationCount: number;
  reason: string | null;
  error: string | null;
}

export interface PushSummary {
  event: "push";
  name: string;
  version: string;
  buildId: string;
  noChange: boolean;
  skippedReason: string | null;
  consumerCount: number;
  updatedConsumerCount: number;
  failedConsumerCount: number;
  skippedConsumerCount: number;
  copied: number;
  removed: number;
  skipped: number;
  binLinkCount: number;
  cacheInvalidationCount: number;
  elapsed: number;
  consumerResults: PushConsumerResult[];
}

export interface WorkspaceWatchBuildResult {
  failedPackages: Set<string>;
  skippedPackages: Set<string>;
}

/**
 * Publish a package to the store, then inject into all registered consumers.
 * Shared by both `push` and `dev` commands.
 */
export async function doPush(
  packageDir: string,
  options: PushOptions = {}
): Promise<PushSummary> {
  const timer = new Timer();

  // Publish to store
  const result = await publish(packageDir, {
    runScripts: options.runScripts,
    force: options.force,
    historyLimit: options.historyLimit,
    preflight: options.preflight,
  });
  if (result.unchanged) {
    const entry = await getStoreEntry(result.name, result.version);
    if (entry) {
      return pushStoreEntry(entry, {
        force: options.force,
        timer,
        emitOutput: options.emitOutput,
        noConsumersStatus: "available",
        noChange: true,
        skippedReason: "content unchanged",
      });
    } else {
      const summary = createEmptySummary(result.name, result.version, result.buildId, timer.elapsedMs());
      summary.noChange = true;
      summary.skippedReason = "content unchanged";
      consola.info(
        `No changes to push for ${result.name}@${result.version}` +
          (result.buildId ? ` [${result.buildId}]` : "")
      );
      if (options.emitOutput !== false) output(summary);
      return summary;
    }
  }

  if (isDryRun()) {
    const consumers = await consumersToPushTo(result.name);
    const summary = createEmptySummary(result.name, result.version, result.buildId, timer.elapsedMs());
    summary.skippedReason = "dry-run";
    summary.consumerCount = consumers.length;
    summary.skippedConsumerCount = consumers.length;
    summary.consumerResults = consumers.map((consumerPath) => ({
      consumerPath,
      status: "skipped",
      copied: 0,
      removed: 0,
      skipped: 0,
      binLinkCount: 0,
      cacheInvalidationCount: 0,
      reason: "dry-run publish preview; store entry was not written",
      error: null,
    }));
    consola.info(
      `Dry-run: would publish ${result.name}@${result.version}` +
        (result.buildId ? ` [${result.buildId}]` : "") +
        ". Skipping consumer injection preview because the store entry was not written."
    );
    if (options.emitOutput !== false) output(summary);
    return summary;
  }

  // Get the store entry
  const entry = await getStoreEntry(result.name, result.version);
  if (!entry) {
    errorWithSuggestion(
      `Failed to read store entry for ${result.name}@${result.version} after publish`
    );
    const summary = createEmptySummary(result.name, result.version, result.buildId, timer.elapsedMs());
    summary.failedConsumerCount = 1;
    summary.consumerResults = [
      {
        consumerPath: packageDir,
        status: "failed",
        copied: 0,
        removed: 0,
        skipped: 0,
        binLinkCount: 0,
        cacheInvalidationCount: 0,
        error: "store entry missing after publish",
        reason: null,
      },
    ];
    if (options.emitOutput !== false) output(summary);
    return summary;
  }

  return pushStoreEntry(entry, {
    force: options.force,
    timer,
    emitOutput: options.emitOutput,
    noConsumersStatus: "published",
  });
}

export interface PushStoreEntryOptions {
  /** Force copy all files, bypassing hash comparison */
  force?: boolean;
  /** Timer to reuse when the store entry push is part of a larger operation */
  timer?: Timer;
  /** Human status when there are no consumers (default: "available") */
  noConsumersStatus?: "published" | "available";
  /** Emit structured output for this push summary (default: true) */
  emitOutput?: boolean;
  /** Mark summary as a no-content-change push */
  noChange?: boolean;
  /** Optional no-change/skip reason for the summary */
  skippedReason?: string;
}

/**
 * Inject an already-published store entry into all registered consumers.
 * Used by rollback so restored history is pushed without republishing source.
 */
export async function pushStoreEntry(
  entry: StoreEntry,
  options: PushStoreEntryOptions = {}
): Promise<PushSummary> {
  const timer = options.timer ?? new Timer();

  // Push to all consumers in parallel
  const consumers = await consumersToPushTo(entry.name);
  if (consumers.length === 0) {
    const status = options.noConsumersStatus ?? "available";
    consola.success(`${entry.name}@${entry.version} ${status} in store`);
    consola.info(
      "No consumers registered yet. Run 'knarr add " + entry.name + "' in a consumer project to start receiving pushes."
    );
    const summary = createEmptySummary(
      entry.name,
      entry.version,
      entry.meta.buildId ?? "",
      timer.elapsedMs()
    );
    summary.noChange = options.noChange ?? false;
    summary.skippedReason = options.skippedReason ?? null;
    if (options.emitOutput !== false) output(summary);
    return summary;
  }

  let totalCopied = 0;
  let totalRemoved = 0;
  let totalSkipped = 0;
  let totalBinLinks = 0;
  let totalCacheInvalidations = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  const results = await Promise.all(
    consumers.map((consumerPath) =>
      consumerLimit(() => pushToConsumer(entry, consumerPath, options.force))
    )
  );

  for (const r of results) {
    if (r.status === "updated") {
      totalCopied += r.copied;
      totalRemoved += r.removed;
      totalSkipped += r.skipped;
      totalBinLinks += r.binLinkCount;
      totalCacheInvalidations += r.cacheInvalidationCount;
      updatedCount++;
    } else if (r.status === "skipped") {
      skippedCount++;
    } else {
      failedCount++;
    }
  }

  const buildId = entry.meta.buildId ?? "";
  const buildTag = buildId ? ` [${buildId}]` : "";
  const detailParts = [
    `${totalCopied} copied`,
    `${totalRemoved} removed`,
    `${totalSkipped} unchanged`,
  ];
  if (totalBinLinks > 0) detailParts.push(`${totalBinLinks} bin links`);
  if (totalCacheInvalidations > 0) {
    detailParts.push(`${totalCacheInvalidations} cache invalidations`);
  }
  if (skippedCount > 0) detailParts.push(`${skippedCount} consumer(s) skipped`);
  if (failedCount > 0) detailParts.push(`${failedCount} failed`);

  const consumerLabel =
    failedCount > 0 || skippedCount > 0
      ? `${updatedCount}/${consumers.length} consumer(s)`
      : `${updatedCount} consumer(s)`;
  const message =
    `Pushed ${entry.name}@${entry.version}${buildTag} to ${consumerLabel} ` +
    `in ${timer.elapsed()} (${detailParts.join(", ")})`;

  if (failedCount > 0) {
    consola.warn(message);
  } else {
    consola.success(message);
  }

  const summary: PushSummary = {
    event: "push",
    name: entry.name,
    version: entry.version,
    buildId,
    noChange: false,
    skippedReason: null,
    consumerCount: consumers.length,
    updatedConsumerCount: updatedCount,
    failedConsumerCount: failedCount,
    skippedConsumerCount: skippedCount,
    copied: totalCopied,
    removed: totalRemoved,
    skipped: totalSkipped,
    binLinkCount: totalBinLinks,
    cacheInvalidationCount: totalCacheInvalidations,
    elapsed: timer.elapsedMs(),
    consumerResults: results,
  };
  summary.noChange = options.noChange ?? false;
  summary.skippedReason = options.skippedReason ?? null;

  if (options.emitOutput !== false) output(summary);
  return summary;
}

async function consumersToPushTo(packageName: string): Promise<string[]> {
  const { registry, problem } = await readConsumersRegistrySafe();
  if (problem) {
    throw new UserError(`Cannot push ${packageName} to its consumers. ${problem.message}`, [problem.hint]);
  }
  return registry[packageName] ?? [];
}

type LinkToPush = { link: LinkEntry } | { result: PushConsumerResult };

function linkToPush(consumerPath: string, packageName: string, read: ConsumerStateRead): LinkToPush {
  if (!read.reliable) {
    const reason = unreliableStateMessage(consumerPath, read.reason);
    consola.warn(`Failed to push to ${consumerPath}: ${reason}`);
    return { result: consumerResult(consumerPath, "failed", { error: reason }) };
  }
  const link = read.state.links[packageName];
  if (!link) {
    verbose(`[push] No link found for ${packageName} in ${consumerPath}, skipping`);
    return { result: consumerResult(consumerPath, "skipped", { reason: "not linked in consumer state" }) };
  }
  return { link };
}

function consumerResult(
  consumerPath: string,
  status: "failed" | "skipped",
  detail: { reason?: string; error?: string }
): PushConsumerResult {
  return {
    consumerPath,
    status,
    copied: 0,
    removed: 0,
    skipped: 0,
    binLinkCount: 0,
    cacheInvalidationCount: 0,
    reason: detail.reason ?? null,
    error: detail.error ?? null,
  };
}

async function pushToConsumer(
  entry: StoreEntry,
  consumerPath: string,
  force: boolean | undefined
): Promise<PushConsumerResult> {
  try {
    const unlocked = linkToPush(consumerPath, entry.name, await readConsumerState(consumerPath));
    if ("result" in unlocked) return unlocked.result;
    return await withLinkLock(consumerPath, entry.name, async (read) => {
      const locked = linkToPush(consumerPath, entry.name, read);
      if ("result" in locked) return locked.result;
      const { link } = locked;

      const projectPackageManager = await inspectProjectPackageManager(consumerPath);
      const packageManager = projectPackageManager.resolve(link.packageManager).packageManager;
      const backedUp = await refreshBackupFromInstall(consumerPath, entry, packageManager, link);
      if (!link.marked) await writeRestoreScript(consumerPath);
      const injectResult = await inject(entry, consumerPath, packageManager, { force });

      await addLink(consumerPath, entry.name, {
        ...link,
        backupExists: link.backupExists || backedUp,
        version: entry.version,
        contentHash: injectResult.entry.meta.contentHash,
        linkedAt: new Date().toISOString(),
        buildId: injectResult.entry.meta.buildId ?? "",
        packageManager,
        marked: true,
      });

      return {
        consumerPath,
        status: "updated",
        copied: injectResult.copied,
        removed: injectResult.removed,
        skipped: injectResult.skipped,
        binLinkCount: injectResult.binLinkCount,
        cacheInvalidationCount: injectResult.cacheInvalidationCount,
        reason: null,
        error: null,
      } satisfies PushConsumerResult;
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    consola.warn(`Failed to push to ${consumerPath}: ${message}`);
    return consumerResult(consumerPath, "failed", { error: message });
  }
}

function createEmptySummary(
  name: string,
  version: string,
  buildId: string,
  elapsed: number
): PushSummary {
  return {
    event: "push",
    name,
    version,
    buildId,
    noChange: false,
    skippedReason: null,
    consumerCount: 0,
    updatedConsumerCount: 0,
    failedConsumerCount: 0,
    skippedConsumerCount: 0,
    copied: 0,
    removed: 0,
    skipped: 0,
    binLinkCount: 0,
    cacheInvalidationCount: 0,
    elapsed,
    consumerResults: [],
  };
}

export interface WatchConfig {
  buildCmd?: string;
  patterns?: string[];
}

/** Common CLI args shared by push --watch and dev */
export interface WatchArgs {
  build?: string;
  "skip-build"?: boolean;
  debounce?: string;
  cooldown?: string;
  notify?: boolean;
  cascade?: boolean;
}

function parseMs(flag: "debounce" | "cooldown", value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new UserError(
      `Invalid --${flag} value "${value}": expected a whole number of milliseconds, 0 or more.`,
      [`Pass for example --${flag} 500.`]
    );
  }
  return Number(value);
}

export function parseWatchDelays(args: WatchArgs): { debounce?: number; cooldown?: number } {
  const debounce = parseMs("debounce", args.debounce);
  const cooldown = parseMs("cooldown", args.cooldown);
  return {
    ...(debounce !== undefined && { debounce }),
    ...(cooldown !== undefined && { cooldown }),
  };
}

export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Start watch mode: resolve config, start watcher, wait for signal.
 * Shared by both `push --watch` and `dev` commands.
 * Merge priority: CLI args > package.json#knarr > auto-detection.
 */
export async function startWatchMode(
  packageDir: string,
  args: WatchArgs,
  push: () => Promise<unknown>
): Promise<void> {
  const { startWatcher } = await import("./watcher.js");
  const config = await loadKnarrConfig(packageDir);
  const { buildCmd, patterns } = await resolveWatchConfig(packageDir, args, config);

  const notify = args.notify ?? config.notify ?? false;
  const delays = parseWatchDelays(args);
  const watcher = await startWatcher(
    packageDir,
    {
      patterns,
      buildCmd,
      debounce: delays.debounce ?? config.debounce,
      cooldown: delays.cooldown ?? config.cooldown,
      notify,
    },
    async () => {
      await push();
    }
  );

  await new Promise<void>((resolve) => {
    // Always resolve: a failing close() must not leave Ctrl+C hanging.
    const cleanup = () => {
      consola.info("Stopping watcher...");
      watcher
        .close()
        .catch((err: unknown) => {
          consola.warn(`Watcher did not close cleanly: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(resolve);
    };
    for (const signal of STOP_SIGNALS) process.once(signal, cleanup);
  });
}

/**
 * Run the watch-mode build command once before the initial publish/push.
 * Returns false when a configured build fails, so callers can skip publishing
 * stale output while still entering watch mode.
 */
export async function runInitialWatchBuild(
  packageDir: string,
  args: WatchArgs,
  config?: KnarrConfig,
  label?: string
): Promise<boolean> {
  const resolvedConfig = config ?? await loadKnarrConfig(packageDir);
  const { buildCmd } = await resolveWatchConfig(packageDir, args, resolvedConfig, label);
  if (!buildCmd) return true;

  if (isDryRun()) {
    recordMutation({ type: "command-skip", path: packageDir, detail: buildCmd });
    return true;
  }

  const { runBuildCommand } = await import("./watcher.js");
  const success = await runBuildCommand(buildCmd, packageDir, label);
  if (!success) {
    consola.warn(`${label ? `${label}: ` : ""}Initial build failed; skipping initial push. Watch mode will continue.`);
  }
  return success;
}

/**
 * Run the publish-and-inject that precedes watch mode, reporting a failure
 * instead of throwing. A watcher has to survive it: the next save retries.
 */
export async function runInitialWatchPush(
  push: () => Promise<unknown>
): Promise<void> {
  try {
    await push();
  } catch (err) {
    if (isDryRun() || err instanceof PrivatePackageError) throw err;
    consola.warn(
      `Initial push failed: ${(err instanceof Error ? err.message : String(err)).replace(/[.\s]+$/, "")}. ` +
        "Watching anyway. Fix the error and save to retry."
    );
  }
}

/**
 * Run initial watch builds for all publishable workspace packages in
 * dependency-first order.
 */
export async function runInitialWorkspaceWatchBuilds(
  startDir: string,
  args: WatchArgs
): Promise<WorkspaceWatchBuildResult> {
  const {
    buildReverseAdjacency,
    buildWorkspaceGraph,
    filterPublishableWorkspaceGraph,
  } = await import("../utils/workspace.js");
  const { topoSort } = await import("../utils/topo-sort.js");

  const discovered = await buildWorkspaceGraph(startDir);
  const graph = filterPublishableWorkspaceGraph(discovered);
  if (graph.packages.length === 0) {
    return {
      failedPackages: new Set(),
      skippedPackages: new Set(),
    };
  }

  const ordered = topoSort(graph.adjacency);

  const nameToDir = new Map(graph.packages.map((p) => [p.name, p.dir]));
  const reverseAdjacency = buildReverseAdjacency(graph.adjacency);
  const failedPackages = new Set<string>();
  const skippedPackages = new Set<string>();
  const blockedBy = new Map<string, string>();

  for (const name of ordered) {
    const dir = nameToDir.get(name);
    if (!dir) continue;
    const failedDependency = blockedBy.get(name);
    if (failedDependency !== undefined) {
      skippedPackages.add(name);
      consola.warn(`${name}: Skipping initial build and push because ${failedDependency} failed to build`);
      continue;
    }

    const success = await runInitialWatchBuild(dir, args, undefined, name);
    if (!success) {
      failedPackages.add(name);
      markTransitiveDependentsBlocked(name, name, reverseAdjacency, blockedBy);
    }
  }
  return { failedPackages, skippedPackages };
}

function markTransitiveDependentsBlocked(
  failed: string,
  name: string,
  reverseAdjacency: Map<string, Set<string>>,
  blockedBy: Map<string, string>
): void {
  for (const dependent of reverseAdjacency.get(name) ?? []) {
    if (blockedBy.has(dependent)) continue;
    blockedBy.set(dependent, failed);
    markTransitiveDependentsBlocked(failed, dependent, reverseAdjacency, blockedBy);
  }
}

/** resolveWatchConfig runs for the initial build and again for the watcher: log each choice once. */
const announcedBuildCommands = new Set<string>();
function announceBuildCommand(packageDir: string, message: string): void {
  const key = JSON.stringify([packageDir, message]);
  if (announcedBuildCommands.has(key)) return;
  announcedBuildCommands.add(key);
  consola.info(message);
}

async function readOutputDirs(packageDir: string): Promise<Set<string>> {
  let pkg: JsonObject;
  try {
    pkg = await readJsonObject(join(packageDir, "package.json"));
  } catch {
    return new Set();
  }
  const topDir = (p: string | undefined): string | [] => p?.replace(/^\.\//, "").split(/[\\/]/)[0] ?? [];
  const files = pkg["files"];
  const publishedDirs = (Array.isArray(files) ? files.filter((f): f is string => typeof f === "string") : [])
    .flatMap(topDir)
    .filter((dir) => dir !== "src");
  const entryDirs = ["main", "module", "types"].flatMap((field) => topDir(stringField(pkg, field)));
  const exportDirs = exportTargets(pkg["exports"]).flatMap(topDir);
  return new Set([...publishedDirs, ...entryDirs, ...exportDirs]);
}

function exportTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (isJsonObject(value)) return Object.values(value).flatMap(exportTargets);
  return [];
}

/**
 * Resolve build command and watch patterns from CLI args, config, and auto-detection.
 * Merge priority: CLI args > package.json#knarr > auto-detection.
 */
export async function resolveWatchConfig(
  packageDir: string,
  args: { build?: string; "skip-build"?: boolean },
  config?: KnarrConfig,
  label?: string
): Promise<WatchConfig> {
  const prefix = label ? `${label}: ` : "";
  let buildCmd: string | undefined = args.build;
  let patterns: string[] | undefined = config?.watchPatterns;

  if (args.build) {
    // Explicit CLI: use as-is
  } else if (args["skip-build"]) {
    // Explicitly no build
  } else if (config?.buildCmd) {
    // From package.json#knarr
    buildCmd = config.buildCmd;
    announceBuildCommand(packageDir, `${prefix}Using build command from config: ${buildCmd}`);
  } else {
    // Auto-detect from package.json scripts
    const pm = (
      await inspectProjectPackageManager(packageDir)
    ).resolve().packageManager;
    const detected = await detectBuildCommand(packageDir, pm);
    if (detected) {
      buildCmd = detected;
      announceBuildCommand(packageDir, `${prefix}Auto-detected build command: ${detected}`);
    }
  }

  if (buildCmd && !patterns) {
    // With a build command: watch source directories that actually exist.
    // Avoids infinite loop where build output (dist/) triggers another build.
    const { exists } = await import("../utils/fs.js");
    const outputDirs = await readOutputDirs(packageDir);
    const candidates = ["src", "lib", "source", "app", "pages", "components"]
      .filter((dir) => !outputDirs.has(dir));
    const existing = (await Promise.all(
      candidates.map(async (dir) => ({
        dir,
        exists: await exists(join(packageDir, dir)),
      }))
    )).filter((c) => c.exists).map((c) => c.dir);
    patterns = existing.length > 0 ? existing : ["src"];
    verbose(`[watch] Using source patterns with build command: ${patterns.join(", ")}`);
  } else if (buildCmd && patterns) {
    verbose(`[watch] Using configured watch patterns with build command: ${patterns.join(", ")}`);
  } else {
    // Without a build command: watch the package.json `files` field (typically dist/)
    announceBuildCommand(packageDir, `${prefix}No build command detected — watching output directories directly`);
    try {
      const files = (await readJsonObject(join(packageDir, "package.json")))["files"];
      const fileList = Array.isArray(files) ? files.filter((f): f is string => typeof f === "string") : [];
      if (fileList.length > 0) {
        patterns = fileList;
        consola.info(`${prefix}Watching from package.json "files": ${patterns.join(", ")}`);
      } else {
        consola.warn(
          `${prefix}No "files" field in package.json — falling back to watching src/ and lib/. ` +
          `Add a "files" field or use --build to specify a build command.`
        );
      }
    } catch (err) {
      verbose(
        `[watch] Could not read package.json: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return { buildCmd, patterns };
}

/**
 * Start watch mode for all workspace packages.
 * When cascade is enabled (default), rebuilding a package automatically
 * triggers rebuilds of its dependents in the workspace.
 */
export async function startMultiWatchMode(
  startDir: string,
  args: WatchArgs,
  pushOptions: PushOptions
): Promise<void> {
  const cascade = args.cascade !== false;
  const { WatchOrchestrator } = await import("./watch-orchestrator.js");

  const orchestrator = new WatchOrchestrator(cascade);
  await orchestrator.start(startDir, args, pushOptions);
}
