import { defineCommand } from "citty";
import { resolve } from "node:path";
import { consola } from "../utils/console.js";
import pLimit from "../utils/concurrency.js";
import { publish } from "../core/publisher.js";
import { getConsumers } from "../core/tracker.js";
import { Timer } from "../utils/timer.js";
import { suppressHumanOutput, output } from "../utils/output.js";
import { errorWithSuggestion, exitWithError } from "../utils/errors.js";
import { isDryRun, verbose } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import { objectField, readJsonObject, stringField } from "../utils/json.js";

const publishLimit = pLimit(4);

export interface PublishRecursiveOutput {
  recursive: true;
  packageCount: number;
  published: number;
  skipped: number;
  failed: number;
  elapsed: number;
}

export default defineCommand({
  meta: {
    name: "publish",
    description: "Publish current package to the Knarr store",
  },
  args: {
    dir: {
      type: "positional",
      description: "Package directory (default: current directory)",
      required: false,
    },
    private: {
      type: "boolean",
      description: "Allow publishing private packages",
      default: false,
    },
    scripts: {
      type: "boolean",
      description: "Run prepack/postpack lifecycle hooks",
      negativeDescription: "Skip prepack/postpack lifecycle hooks",
      default: true,
    },
    recursive: {
      type: "boolean",
      alias: "r",
      description: "Publish all packages in the workspace",
      default: false,
    },
    check: {
      type: "boolean",
      description: "Run pre-flight validation checks",
      negativeDescription: "Skip pre-flight validation checks",
      default: true,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    const timer = new Timer();
    const dir = resolve(args.dir || ".");

    const publishOpts = {
      allowPrivate: args.private,
      runScripts: args.scripts,
    };

    if (args.check && !args.recursive) {
      const { runPreflightChecks } = await import("../utils/preflight.js");
      const issues = await runPreflightChecks(dir);
      for (const issue of issues) {
        if (issue.severity === "error") {
          consola.error(`[${issue.code}] ${issue.message}`);
        } else {
          consola.warn(`[${issue.code}] ${issue.message}`);
        }
      }
    }

    if (args.recursive) {
      verbose(`[publish] Discovering workspace packages from ${dir}`);
      const { findWorkspacePackages } = await import("../utils/workspace.js");
      const packages = await findWorkspacePackages(dir);

      if (packages.length === 0) {
        errorWithSuggestion(
          "No workspace packages found. Make sure you're in a workspace root or subdirectory."
        );
        process.exit(1);
      }

      let published = 0;
      let skipped = 0;
      let failed = 0;

      const results = await Promise.all(
        packages.map((pkgDir) =>
          publishLimit(async () => {
            try {
              const manifest = await readJsonObject(resolve(pkgDir, "package.json"));
              const publishesFromDirectory = stringField(objectField(manifest, "publishConfig") ?? {}, "directory") !== undefined;
              if (manifest["private"] === true && !publishesFromDirectory && !args.private) {
                consola.info(`Skipping private package ${stringField(manifest, "name") ?? pkgDir}`);
                return "skipped" as const;
              }
              const result = await publish(pkgDir, publishOpts);
              return result.unchanged ? ("skipped" as const) : ("published" as const);
            } catch (err) {
              consola.warn(
                `Failed to publish ${pkgDir}: ${err instanceof Error ? err.message : String(err)}`
              );
              return "failed" as const;
            }
          })
        )
      );
      for (const r of results) {
        if (r === "published") published++;
        else if (r === "skipped") skipped++;
        else failed++;
      }

      consola.success(
        `Workspace publish: ${published} published, ${skipped} skipped, ${failed} failed`
      );
      output({
        recursive: true,
        packageCount: packages.length,
        published,
        skipped,
        failed,
        elapsed: timer.elapsedMs(),
      } satisfies PublishRecursiveOutput);
      if (failed > 0) process.exitCode = 1;
    } else {
      verbose(`[publish] Publishing from ${dir}`);
      try {
        const result = await publish(dir, publishOpts);
        output({ ...result, elapsed: timer.elapsedMs() });
        if (!result.unchanged && !isDryRun()) {
          // publish only updates the store; linked apps keep the old copy until a push.
          const consumers = await getConsumers(result.name);
          if (consumers.length > 0) {
            consola.info(
              `${consumers.length} linked project(s) still have the previous build. ` +
                "Run `knarr push` to update them, or `knarr dev` to keep them in sync as you edit."
            );
          }
        }
      } catch (err) {
        exitWithError(err);
      }
    }

    if (isDryRun()) printDryRunReport();
  },
});
