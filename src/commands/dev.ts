import { defineCommand } from "citty";
import { resolve } from "node:path";
import { suppressHumanOutput } from "../utils/output.js";
import {
  doPush,
  runInitialWatchBuild,
  runInitialWorkspaceWatchBuilds,
  startWatchMode,
  startMultiWatchMode,
} from "../core/push-engine.js";
import { doPushAll } from "../core/batch-push.js";
import { loadKnarrConfig } from "../utils/config.js";
import { isDryRun, setNdjsonOutput } from "../utils/logger.js";
import { printDryRunReport } from "../utils/dry-run.js";

export default defineCommand({
  meta: {
    name: "dev",
    description:
      "Watch, rebuild, and push to all consumers. Auto-detects build command.",
  },
  args: {
    all: {
      type: "boolean",
      description: "Watch all workspace packages in dependency order",
      default: false,
    },
    build: {
      type: "string",
      description: "Override build command (default: auto-detect from package.json)",
    },
    "skip-build": {
      type: "boolean",
      description: "Watch output dirs directly, skip build command detection",
      default: false,
    },
    debounce: {
      type: "string",
      description: "Debounce delay in ms (default: 500)",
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
      description: "Ring terminal bell on push completion",
      default: false,
    },
    cascade: {
      type: "boolean",
      description: "Rebuild dependents when a package rebuilds in --all mode",
      negativeDescription: "Disable cascading rebuilds in --all mode",
      default: true,
    },
  },
  async run({ args }) {
    suppressHumanOutput();
    setNdjsonOutput();
    const packageDir = resolve(".");
    const config = await loadKnarrConfig(packageDir);
    const pushOptions = {
      runScripts: args.scripts,
      force: args.force,
      historyLimit: config.historyLimit,
    };

    if (args.all) {
      const initialBuild = await runInitialWorkspaceWatchBuilds(packageDir, args);
      const skipPackages = new Set([
        ...initialBuild.failedPackages,
        ...initialBuild.skippedPackages,
      ]);
      if (initialBuild.canPush) {
        // Initial push all workspace packages in topo order
        await doPushAll(packageDir, { ...pushOptions, skipPackages });
      }
      if (isDryRun()) { printDryRunReport(); return; }

      // Watch all workspace packages
      await startMultiWatchMode(packageDir, args, pushOptions);
    } else {
      const push = () => doPush(packageDir, pushOptions);

      const initialBuildOk = await runInitialWatchBuild(packageDir, args, config);
      if (initialBuildOk) {
        // Initial push
        await push();
      }
      if (isDryRun()) { printDryRunReport(); return; }

      // Start watching
      await startWatchMode(packageDir, args, push);
    }
  },
});
