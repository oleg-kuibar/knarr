import { defineCommand } from "citty";
import { resolve } from "node:path";
import { consola } from "../utils/console.js";
import { pc } from "../utils/colors.js";
import { listHistory, restoreHistoryEntry, resolveHistoryLimit } from "../core/history.js";
import { getStoreEntry } from "../core/store.js";
import { resolvePublishManifest } from "../core/publisher.js";
import { pushStoreEntry } from "../core/push-engine.js";
import type { PushSummary } from "../core/push-engine.js";
import { loadKnarrConfig } from "../utils/config.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { UserError } from "../utils/user-error.js";
import { isDryRun } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import type { PackageJson } from "../types.js";
import { asPackageJson, readJsonObject } from "../utils/json.js";

interface RollbackOutput {
  rolledBack: boolean;
  buildId: string | null;
  pushSucceeded: boolean;
  pushSummary: PushSummary | null;
  pushError: string | null;
}

function outputRollback(result: Partial<RollbackOutput>): void {
  output({
    rolledBack: result.rolledBack ?? false,
    buildId: result.buildId ?? null,
    pushSucceeded: result.pushSucceeded ?? false,
    pushSummary: result.pushSummary ?? null,
    pushError: result.pushError ?? null,
  });
}

export default defineCommand({
  meta: {
    name: "rollback",
    description: "Restore a previous build from history",
  },
  args: {
    "build-id": {
      type: "string",
      description: "Specific build ID to restore (default: previous build)",
    },
    yes: {
      type: "boolean",
      alias: "y",
      description: "Skip confirmation prompts",
      default: false,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    const packageDir = resolve(".");

    let rootPkg: PackageJson | null;
    try {
      rootPkg = asPackageJson(await readJsonObject(resolve(packageDir, "package.json")));
    } catch {
      throw new UserError("No package.json found in current directory");
    }

    const pkg = rootPkg && (await resolvePublishManifest(packageDir, rootPkg)).filePkg;
    if (!pkg?.name || !pkg.version) {
      throw new UserError("package.json missing name or version field");
    }

    const entries = await listHistory(pkg.name, pkg.version);
    if (entries.length === 0) {
      consola.info("No build history available");
      outputRollback({ rolledBack: false });
      process.exitCode = 1;
      return;
    }

    // Determine which build to restore
    let targetBuildId: string;
    if (args["build-id"]) {
      targetBuildId = args["build-id"];
      const found = entries.find((e) => e.buildId === targetBuildId);
      if (!found) {
        consola.error(`Build ${targetBuildId} not found in history`);
        consola.info("Available builds:");
        for (const entry of entries) {
          consola.log(
            `  ${pc.cyan(entry.buildId)}  ${pc.dim(entry.publishedAt)}`
          );
        }
        outputRollback({ rolledBack: false });
        process.exitCode = 1;
        return;
      }
    } else {
      // Default: previous build (most recent in history; entries is non-empty here)
      const [latest] = entries;
      if (!latest) throw new Error("No build history available");
      targetBuildId = latest.buildId;
    }

    const target = entries.find((e) => e.buildId === targetBuildId);
    if (!target) throw new Error(`Build ${targetBuildId} is not in history`);

    if (!args.yes) {
      const confirmed = await consola.prompt(
        `Restore build ${targetBuildId} (published ${target.publishedAt})?`,
        { type: "confirm" }
      );
      if (!confirmed || typeof confirmed === "symbol") {
        consola.info("Cancelled");
        outputRollback({ rolledBack: false, buildId: targetBuildId });
        return;
      }
    }

    const config = await loadKnarrConfig(packageDir);
    const limit = resolveHistoryLimit(config.historyLimit);
    const restored = await restoreHistoryEntry(pkg.name, pkg.version, targetBuildId, limit);

    if (!restored) {
      consola.error(`Failed to restore build ${targetBuildId}`);
      outputRollback({ rolledBack: false, buildId: targetBuildId });
      process.exitCode = 1;
      return;
    }

    consola.success(
      `Restored ${pkg.name}@${pkg.version} to build ${targetBuildId}`
    );

    let pushSummary: PushSummary | null = null;
    let pushError: string | undefined;

    // Auto-push to all consumers
    try {
      const entry = await getStoreEntry(pkg.name, pkg.version);
      if (entry) {
        pushSummary = await pushStoreEntry(entry, {
          force: true,
          emitOutput: false,
        });
        if (pushSummary.failedConsumerCount > 0) {
          process.exitCode = 1;
        }
      } else {
        pushError = `Store entry missing after rollback for ${pkg.name}@${pkg.version}`;
        consola.warn(pushError);
        process.exitCode = 1;
      }
    } catch (err) {
      pushError = err instanceof Error ? err.message : String(err);
      consola.warn(
        `Push after rollback failed: ${pushError}`
      );
      process.exitCode = 1;
    }

    outputRollback({
      rolledBack: true,
      buildId: targetBuildId,
      pushSucceeded: pushSummary ? pushSummary.failedConsumerCount === 0 : false,
      pushSummary,
      pushError,
    });

    if (isDryRun()) printDryRunReport();
  },
});
