import { defineCommand } from "citty";
import { resolve } from "node:path";
import { consola } from "../utils/console.js";
import { readConsumerState, unreliableStateMessage } from "../core/tracker.js";
import { errorWithSuggestion } from "../utils/errors.js";
import { UserError } from "../utils/user-error.js";
import { restoreLinks } from "../core/restore-links.js";
import { Timer } from "../utils/timer.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { isDryRun } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import { inspectProjectPackageManager } from "../utils/package-manager.js";
import { writeRestoreScript } from "../utils/init-helpers.js";

export interface RestoreOutput {
  restored: number;
  failed: number;
  failedPackages: string[];
  elapsed: number;
}

export default defineCommand({
  meta: {
    name: "restore",
    description:
      "Re-inject all linked packages (use after npm install wipes overrides)",
  },
  args: {
    silent: {
      type: "boolean",
      description: "Suppress output when no packages are linked (for postinstall scripts)",
      default: false,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    const timer = new Timer();
    const consumerPath = resolve(".");
    const read = await readConsumerState(consumerPath);
    if (!read.reliable) {
      errorWithSuggestion(unreliableStateMessage(consumerPath, read.reason));
      output({ restored: 0, failed: 0, failedPackages: [], elapsed: timer.elapsedMs() } satisfies RestoreOutput);
      process.exitCode = 1;
      return;
    }

    // Check for Yarn PnP incompatibility
    const projectPackageManager = await inspectProjectPackageManager(
      consumerPath
    );
    const currentPackageManager = projectPackageManager.resolve();
    if (!currentPackageManager.nodeModulesCompatible) {
      throw new UserError(currentPackageManager.incompatibilityReason);
    }

    const links = Object.entries(read.state.links);
    if (links.length === 0) {
      if (!args.silent) {
        consola.info("No linked packages in this project");
      }
      output({ restored: 0, failed: 0, failedPackages: [], elapsed: timer.elapsedMs() } satisfies RestoreOutput);
      return;
    }

    // Keep the postinstall helper pointing at a CLI that exists. Only the local
    // script: never rewrite package.json here, since restore runs inside installs.
    await writeRestoreScript(consumerPath);

    let restored = 0;
    let failed = 0;

    const results = await restoreLinks(consumerPath, projectPackageManager, links.map(([name]) => name));

    const failedPackages: string[] = [];
    for (const r of results) {
      if (r.success) {
        consola.success(
          `Restored ${r.packageName} (${r.copied} files)`
        );
        restored++;
      } else {
        failed++;
        failedPackages.push(r.packageName);
      }
    }

    consola.info(
      `Restore complete: ${restored} restored, ${failed} failed in ${timer.elapsed()}`
    );
    output({ restored, failed, failedPackages, elapsed: timer.elapsedMs() } satisfies RestoreOutput);
    if (failed > 0) process.exitCode = 1;

    if (isDryRun()) printDryRunReport();
  },
});
