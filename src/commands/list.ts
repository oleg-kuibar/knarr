import { defineCommand } from "citty";
import { resolve } from "node:path";
import { consola } from "../utils/console.js";
import { pc } from "../utils/colors.js";
import {
  readConsumerState,
  readConsumersRegistry,
  unreliableStateMessage,
} from "../core/tracker.js";
import { errorWithSuggestion } from "../utils/errors.js";
import { UserError } from "../utils/user-error.js";
import { listHistory as listBuildHistory } from "../core/history.js";
import { listStoreEntries, getStoreEntry } from "../core/store.js";
import pLimit from "../utils/concurrency.js";
import { dirSize } from "../utils/fs.js";
import { formatBytes } from "../utils/format.js";
import { ownRecord } from "../utils/json.js";
import type { OwnRecord } from "../types.js";
import { suppressHumanOutput, output } from "../utils/output.js";

export interface ListStoreOutput {
  entries: {
    name: string;
    version: string;
    buildId: string | null;
    publishedAt: string;
    sourcePath: string;
    consumerCount: number;
    size: number;
  }[];
  totalSize: number;
}

export interface ListHistoryOutput {
  history: OwnRecord<
    { buildId: string; publishedAt: string; replacedAt: string; contentHash: string }[]
  >;
}

export default defineCommand({
  meta: {
    name: "list",
    description: "List linked packages in current project or in the store",
  },
  args: {
    store: {
      type: "boolean",
      description: "List all packages in the global Knarr store",
      default: false,
    },
    history: {
      type: "boolean",
      description: "Show build history for linked packages",
      default: false,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    if (args.store && args.history) {
      throw new UserError(
        "--store and --history list different things. Run `knarr list --store` for the global store, or `knarr list --history` for this project's build history."
      );
    }
    if (args.store) {
      await listStore();
    } else if (args.history) {
      await listHistory();
    } else {
      await listProject();
    }
  },
});

async function listProject() {
  const consumerPath = resolve(".");
  const read = await readConsumerState(consumerPath);
  if (!read.reliable) {
    errorWithSuggestion(unreliableStateMessage(consumerPath, read.reason));
    output({ packages: [] });
    process.exitCode = 1;
    return;
  }
  const links = Object.entries(read.state.links);

  if (links.length === 0) {
    consola.info("No linked packages in this project");
    output({ packages: [] });
    return;
  }

  consola.info(`Linked packages (${links.length}):\n`);

  // Check staleness in parallel
  const limit = pLimit(8);
  const packages = await Promise.all(
    links.map(([name, link]) =>
      limit(async () => {
        const storeEntry = await getStoreEntry(name, link.version);
        const stale = !!(storeEntry && storeEntry.meta.contentHash !== link.contentHash);
        return { name, version: link.version, buildId: link.buildId ?? null, stale, sourcePath: link.sourcePath };
      })
    )
  );

  for (const pkg of packages) {
    const buildTag = pkg.buildId ? `[${pkg.buildId}]` : "[--------]";
    const staleTag = pkg.stale ? pc.yellow(" (stale)") : "";
    consola.log(
      `  ${pc.cyan(pkg.name)} ${pc.dim("@" + pkg.version)} ${pc.dim(buildTag)}${staleTag}  ← ${pc.dim(pkg.sourcePath)}`
    );
  }
  output({ packages });
}

async function listStore() {
  const [entries, registry] = await Promise.all([
    listStoreEntries(),
    readConsumersRegistry(),
  ]);

  if (entries.length === 0) {
    consola.info("Knarr store is empty");
    output({ entries: [], totalSize: 0 } satisfies ListStoreOutput);
    return;
  }

  // Measure sizes in parallel
  const sizeLimit = pLimit(8);
  const sizes = await Promise.all(
    entries.map((entry) => sizeLimit(() => dirSize(entry.packageDir)))
  );
  const totalSize = sizes.reduce((sum, s) => sum + s, 0);

  consola.info(`Store entries (${entries.length}, ${formatBytes(totalSize)} total):\n`);
  const storeEntries: ListStoreOutput["entries"] = [];
  for (const [i, entry] of entries.entries()) {
    const size = sizes[i] ?? 0;
    const age = getRelativeTime(new Date(entry.meta.publishedAt));
    const buildTag = entry.meta.buildId ? `[${entry.meta.buildId}]` : "[--------]";
    const consumerCount = registry[entry.name]?.length ?? 0;
    const consumersTag = consumerCount > 0
      ? pc.green(`${consumerCount} consumer${consumerCount > 1 ? "s" : ""}`)
      : pc.dim("no consumers");
    consola.log(
      `  ${pc.cyan(entry.name)} ${pc.dim("@" + entry.version)} ${pc.dim(buildTag)}  ${pc.dim(formatBytes(size))}  ${pc.dim(`published ${age}`)}  ${consumersTag}`
    );
    consola.log(`    ${pc.dim(`from: ${entry.meta.sourcePath}`)}`);
    storeEntries.push({
      name: entry.name,
      version: entry.version,
      buildId: entry.meta.buildId ?? null,
      publishedAt: entry.meta.publishedAt,
      sourcePath: entry.meta.sourcePath,
      consumerCount,
      size,
    });
  }
  output({ entries: storeEntries, totalSize } satisfies ListStoreOutput);
}

async function listHistory() {
  const consumerPath = resolve(".");
  const read = await readConsumerState(consumerPath);
  const result: ListHistoryOutput = { history: ownRecord() };
  if (!read.reliable) {
    errorWithSuggestion(unreliableStateMessage(consumerPath, read.reason));
    output(result);
    process.exitCode = 1;
    return;
  }
  const links = Object.entries(read.state.links);

  if (links.length === 0) {
    consola.info("No linked packages in this project");
    output(result);
    return;
  }

  for (const [name, link] of links) {
    const entries = await listBuildHistory(name, link.version);
    consola.info(`${pc.cyan(name)} ${pc.dim("@" + link.version)} — ${entries.length} historical build(s)`);
    for (const entry of entries) {
      const replacedAge = getRelativeTime(new Date(entry.replacedAt));
      consola.log(
        `  ${pc.dim(entry.buildId)}  ${pc.dim(`replaced ${replacedAge}`)}`
      );
    }
    result.history[name] = entries.map((e) => ({
      buildId: e.buildId,
      publishedAt: e.publishedAt,
      replacedAt: e.replacedAt,
      contentHash: e.contentHash,
    }));
  }

  output(result);
}

function getRelativeTime(date: Date): string {
  const diff = Date.now() - date.getTime();
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
