import { defineCommand } from "citty";
import { resolve, join } from "node:path";
import { consola } from "../utils/console.js";
import { listInterruptedLinks } from "../core/injector.js";
import { readConsumerState } from "../core/tracker.js";
import { removeSinglePackage } from "./remove.js";
import { removeDir, exists } from "../utils/fs.js";
import { removePostinstall } from "../utils/init-helpers.js";
import { getConsumerKnarrDir } from "../utils/paths.js";
import { Timer } from "../utils/timer.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import { errorWithSuggestion } from "../utils/errors.js";

export interface ResetOutput {
  reset: boolean;
  removed: number;
  elapsed: number;
}

export default defineCommand({
  meta: {
    name: "reset",
    description:
      "Remove all Knarr links and teardown Knarr from this project",
  },
  args: {
    yes: {
      type: "boolean",
      alias: "y",
      description: "Skip confirmation prompts",
      default: false,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    const timer = new Timer();
    const consumerPath = resolve(".");
    const knarrDir = getConsumerKnarrDir(consumerPath);

    if (!(await exists(knarrDir))) {
      consola.info("No Knarr setup found in this project");
      output({ reset: false, removed: 0, elapsed: timer.elapsedMs() } satisfies ResetOutput);
      return;
    }

    const { state, reliable } = await readConsumerState(consumerPath);
    if (!reliable) {
      errorWithSuggestion(
        "Refusing to reset: .knarr/state.json is unreadable, so Knarr can't tell which packages it linked or restore their backups. " +
        "Fix or delete .knarr/state.json, then run knarr reset again."
      );
      output({ reset: false, removed: 0, elapsed: timer.elapsedMs() } satisfies ResetOutput);
      process.exitCode = 1;
      return;
    }
    const names = [...Object.keys(state.links), ...(await listInterruptedLinks(consumerPath, state))];

    if (!args.yes) {
      const parts = [];
      if (names.length > 0) {
        parts.push(`remove ${names.length} linked package(s)`);
      }
      parts.push("delete .knarr/ directory", "remove postinstall hook");

      const confirmed = await consola.prompt(
        `Reset Knarr? This will ${parts.join(", ")}.`,
        { type: "confirm" }
      );
      if (!confirmed || typeof confirmed === "symbol") {
        consola.info("Cancelled");
        output({ reset: false, removed: 0, elapsed: timer.elapsedMs() } satisfies ResetOutput);
        return;
      }
    }

    // Remove all linked packages (restores backups)
    verbose(`[reset] Removing ${names.length} linked package(s) from ${consumerPath}`);
    let removed = 0;
    const failed: string[] = [];
    for (const packageName of names) {
      try {
        if (await removeSinglePackage(consumerPath, packageName)) removed++;
        else failed.push(packageName);
      } catch (err) {
        failed.push(packageName);
        consola.warn(
          `Failed to remove ${packageName}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (failed.length > 0) {
      errorWithSuggestion(
        `Reset stopped: ${failed.join(", ")} could not be removed. Knarr kept .knarr/ and its backups so you can run knarr reset again.`
      );
      output({ reset: false, removed, elapsed: timer.elapsedMs() } satisfies ResetOutput);
      process.exitCode = 1;
      if (isDryRun()) printDryRunReport();
      return;
    }

    // Delete .knarr/ directory
    await removeDir(knarrDir);
    consola.success("Removed .knarr/ directory");

    // Remove postinstall hook
    const pkgPath = join(consumerPath, "package.json");
    if (await exists(pkgPath)) {
      const removedHook = await removePostinstall(pkgPath);
      if (removedHook) {
        consola.success("Removed postinstall hook from package.json");
      }
    }

    consola.success(
      `Reset complete: ${removed} package(s) restored in ${timer.elapsed()}`
    );
    output({ reset: true, removed, elapsed: timer.elapsedMs() } satisfies ResetOutput);

    if (isDryRun()) printDryRunReport();
  },
});
