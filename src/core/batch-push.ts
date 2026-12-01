import { consola } from "../utils/console.js";
import {
  buildReverseAdjacency,
  buildWorkspaceGraph,
  filterPublishableWorkspaceGraph,
} from "../utils/workspace.js";
import { topoSort, CycleError } from "../utils/topo-sort.js";
import { doPush } from "./push-engine.js";
import type { PushOptions, PushSummary } from "./push-engine.js";
import { Timer } from "../utils/timer.js";
import { isNdjsonOutput, verbose } from "../utils/logger.js";
import { output } from "../utils/output.js";

export interface PushAllOptions extends PushOptions {
  /**
   * Workspace packages to skip before pushing. Used by watch-mode initial
   * builds so a failed build does not publish stale output.
   */
  skipPackages?: Iterable<string>;
}

export interface PushAllSummary {
  packageCount: number;
  pushed: number;
  failedPackages: string[];
  skippedPackages: string[];
  elapsed: number;
  summaries: PushSummary[];
}

/** Thrown by `doPushAll()` after the run when any package failed to push. */
export class PushAllError extends Error {
  readonly summary: PushAllSummary;

  constructor(message: string, summary: PushAllSummary) {
    super(message);
    this.name = "PushAllError";
    this.summary = summary;
  }
}

/**
 * Push all workspace packages in topological (dependency-first) order.
 * Each package is published and injected sequentially to ensure
 * dependencies are available before dependents.
 *
 * Resolves with the same aggregate that `knarr push --all --json` prints.
 * Throws a `CycleError` for a dependency cycle, and a `PushAllError` carrying
 * the same aggregate after the run when any package failed to push.
 */
export async function doPushAll(
  startDir: string,
  options: PushAllOptions = {}
): Promise<PushAllSummary> {
  const timer = new Timer();
  const streamEachPush = isNdjsonOutput();

  const discovered = await buildWorkspaceGraph(startDir);
  const graph = filterPublishableWorkspaceGraph(discovered);
  if (graph.packages.length === 0) {
    consola.warn("No publishable workspace packages found");
    const empty: PushAllSummary = {
      packageCount: 0,
      pushed: 0,
      failedPackages: [],
      skippedPackages: [],
      elapsed: timer.elapsedMs(),
      summaries: [],
    };
    if (!streamEachPush) output(empty);
    return empty;
  }
  const privateCount = discovered.packages.length - graph.packages.length;
  if (privateCount > 0) {
    consola.info(`Skipping ${privateCount} private workspace package(s)`);
  }

  let ordered: string[];
  try {
    ordered = topoSort(graph.adjacency);
  } catch (err) {
    if (err instanceof CycleError) {
      consola.error(`Cannot push: ${err.message}`);
      throw err;
    }
    throw err;
  }

  // Map names back to directories
  const nameToDir = new Map(graph.packages.map((p) => [p.name, p.dir]));

  consola.info(`Pushing ${ordered.length} packages in dependency order`);
  verbose(`[batch-push] Order: ${ordered.join(" → ")}`);

  const reverseAdjacency = buildReverseAdjacency(graph.adjacency);
  const blocked = new Set(options.skipPackages ?? []);
  for (const name of [...blocked]) {
    markTransitiveDependentsBlocked(name, reverseAdjacency, blocked);
  }

  let success = 0;
  const failed: string[] = [];
  const skipped: string[] = [];
  const summaries: PushSummary[] = [];

  for (const name of ordered) {
    const dir = nameToDir.get(name);
    if (!dir) continue;

    if (blocked.has(name)) {
      verbose(`[batch-push] Skipping ${name}: dependency build/push failed`);
      skipped.push(name);
      continue;
    }

    try {
      const summary = await doPush(dir, { ...options, emitOutput: streamEachPush });
      summaries.push(summary);
      if (summary.failedConsumerCount > 0) {
        failed.push(name);
        markTransitiveDependentsBlocked(name, reverseAdjacency, blocked);
      } else {
        success++;
      }
    } catch (err) {
      consola.warn(
        `Failed to push ${name}: ${err instanceof Error ? err.message : String(err)}`
      );
      failed.push(name);
      markTransitiveDependentsBlocked(name, reverseAdjacency, blocked);
    }
  }

  const result: PushAllSummary = {
    packageCount: ordered.length,
    pushed: success,
    failedPackages: failed,
    skippedPackages: skipped,
    elapsed: timer.elapsedMs(),
    summaries,
  };
  if (!streamEachPush) output(result);

  const details = [
    failed.length > 0 ? `${failed.length} failed` : null,
    skipped.length > 0 ? `${skipped.length} skipped` : null,
  ].filter((part): part is string => part !== null);
  const summaryMessage =
    `Pushed ${success}/${ordered.length} packages in ${timer.elapsed()}` +
    (details.length > 0 ? ` (${details.join(", ")})` : "");
  if (failed.length > 0) {
    consola.warn(summaryMessage);
    throw new PushAllError(`Failed to push ${failed.length} workspace package(s)`, result);
  }
  if (skipped.length > 0) {
    consola.warn(summaryMessage);
    return result;
  }
  consola.success(summaryMessage);
  return result;
}

function markTransitiveDependentsBlocked(
  name: string,
  reverseAdjacency: Map<string, Set<string>>,
  blocked: Set<string>
): void {
  for (const dependent of reverseAdjacency.get(name) ?? []) {
    if (blocked.has(dependent)) continue;
    blocked.add(dependent);
    markTransitiveDependentsBlocked(dependent, reverseAdjacency, blocked);
  }
}
