import { defineCommand } from "citty";
import { resolve } from "node:path";
import { suppressHumanOutput } from "../utils/output.js";
import {
  doPush,
  runInitialWatchBuild,
  runInitialWatchPush,
  runInitialWorkspaceWatchBuilds,
  startWatchMode,
  startMultiWatchMode,
  parseWatchDelays,
} from "../core/push-engine.js";
import { doPushAll } from "../core/batch-push.js";
import { loadKnarrConfig } from "../utils/config.js";
import { isDryRun, setNdjsonOutput } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";
import { preflightMode } from "../utils/preflight.js";

export default defineCommand({
  meta: {
    name: "push",
    description:
      "Publish and push to all consumers. Use --watch for continuous mode.",
  },
  args: {
    watch: {
      type: "boolean",
      description: "Watch for changes and auto-push",
      default: false,
    },
    all: {
      type: "boolean",
      description: "Push all workspace packages in dependency order",
      default: false,
    },
    build: {
      type: "string",
      description: "Build command to run before publishing (watch mode)",
    },
    "skip-build": {
      type: "boolean",
      description: "Watch output dirs directly, skip build command detection",
      default: false,
    },
    debounce: {
      type: "string",
      description: "Debounce delay in ms for watch mode (default: 500)",
    },
    cooldown: {
      type: "string",
      description: "Minimum time between builds in ms (default: 500)",
    },
    scripts: {
      type: "boolean",
      description: "Run prepack/postpack lifecycle hooks",
      negativeDescription: "Skip prepack/postpack lifecycle hooks",
      default: true,
    },
    force: {
      type: "boolean",
      alias: "f",
      description: "Force copy all files, bypassing hash comparison",
      default: false,
    },
    notify: {
      type: "boolean",
      description: "Ring terminal bell on push completion (watch mode)",
    },
    cascade: {
      type: "boolean",
      description: "Rebuild dependents when a package rebuilds in --all watch mode",
      negativeDescription: "Disable cascading rebuilds in --all watch mode",
      default: true,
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
    if (args.watch) setNdjsonOutput();
    parseWatchDelays(args);
    const packageDir = resolve(".");
    const config = await loadKnarrConfig(packageDir);
    const pushOptions = {
      runScripts: args.scripts,
      force: args.force,
      preflight: preflightMode(args.check, args.watch),
    };

    if (args.all) {
      const initialBuild = args.watch
        ? await runInitialWorkspaceWatchBuilds(packageDir, args)
        : {
            failedPackages: new Set<string>(),
            skippedPackages: new Set<string>(),
          };
      const skipPackages = new Set([
        ...initialBuild.failedPackages,
        ...initialBuild.skippedPackages,
      ]);
      const pushAll = () => doPushAll(packageDir, { ...pushOptions, skipPackages });
      if (args.watch) {
        await runInitialWatchPush(pushAll);
      } else {
        await pushAll();
      }
      if (isDryRun()) { printDryRunReport(); return; }

      if (args.watch) {
        await startMultiWatchMode(packageDir, args, pushOptions);
      }
    } else {
      const push = () => doPush(packageDir, pushOptions);

      const initialBuildOk = args.watch
        ? await runInitialWatchBuild(packageDir, args, config)
        : true;
      if (initialBuildOk) {
        if (args.watch) {
          await runInitialWatchPush(push);
        } else {
          const summary = await push();
          if (summary.failedConsumerCount > 0) process.exitCode = 1;
        }
      }
      if (isDryRun()) { printDryRunReport(); return; }

      // Watch mode
      if (args.watch) {
        await startWatchMode(packageDir, args, push);
      }
    }

  },
});
