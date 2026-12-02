import { defineCommand } from "citty";
import { resolve } from "node:path";
import { consola } from "../utils/console.js";
import { pc } from "../utils/colors.js";
import pLimit from "../utils/concurrency.js";
import { readConsumerState, unreliableStateMessage } from "../core/tracker.js";
import { getStoreEntry } from "../core/store.js";
import { describeCopyDrift, linkedTargetIsKnarrCopy, resolveInjectionTarget } from "../core/injector.js";
import { exists } from "../utils/fs.js";
import { errorWithSuggestion } from "../utils/errors.js";
import { suppressHumanOutput, output } from "../utils/output.js";

const checkLimit = pLimit(4);

interface PackageStatus {
  name: string;
  version: string;
  buildId: string;
  issues: string[];
  linkedAt: string;
  sourcePath: string;
}

export default defineCommand({
  meta: {
    name: "status",
    description: "Show status of linked packages with health checks",
  },
  async run() {
    suppressHumanOutput();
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

    consola.info(`Package status (${links.length} linked):\n`);

    // Gather data in parallel
    const statuses = await Promise.all(
      links.map(([name, link]) =>
        checkLimit(async (): Promise<PackageStatus> => {
          const issues: string[] = [];

          // Check if store entry still exists
          const entry = await getStoreEntry(name, link.version);
          if (!entry) {
            issues.push("store entry missing");
          } else if (entry.meta.contentHash !== link.contentHash) {
            issues.push("store has newer content (run knarr update)");
          }

          try {
            const target = await resolveInjectionTarget(
              consumerPath,
              name,
              link.packageManager,
              link.version,
              { warnOnFallback: false }
            );
            if (!(await exists(target))) {
              issues.push("missing from node_modules (run knarr restore)");
            } else if (!(await linkedTargetIsKnarrCopy(consumerPath, name, link))) {
              issues.push("node_modules copy was replaced by the package manager (run knarr restore)");
            } else if (entry && entry.meta.contentHash === link.contentHash) {
              const drift = await describeCopyDrift(entry, target);
              if (drift?.kind === "differs") {
                issues.push(`node_modules copy differs from the store: ${drift.detail} (run knarr restore)`);
              } else if (drift?.kind === "unreadable") {
                issues.push(`cannot compare with the store: ${drift.reason}`);
              }
            }
          } catch (err) {
            issues.push(
              `cannot resolve node_modules target: ${err instanceof Error ? err.message : String(err)}`
            );
          }

          // Check if source directory still exists
          if (!(await exists(link.sourcePath))) {
            issues.push(`source directory missing: ${link.sourcePath}`);
          }

          return {
            name,
            version: link.version,
            buildId: link.buildId ?? "",
            issues,
            linkedAt: link.linkedAt,
            sourcePath: link.sourcePath,
          };
        })
      )
    );

    // Render sequentially for deterministic output
    for (const s of statuses) {
      const statusIcon = s.issues.length === 0 ? pc.green("OK") : pc.yellow("!");
      const buildTag = s.buildId ? `[${s.buildId}]` : "[--------]";
      consola.log(
        `  ${statusIcon} ${pc.cyan(s.name)} ${pc.dim("@" + s.version)} ${pc.dim(buildTag)}`
      );
      consola.log(
        `    ${pc.dim(`linked ${new Date(s.linkedAt).toLocaleString()} from ${s.sourcePath}`)}`
      );

      for (const issue of s.issues) {
        consola.log(`    ${pc.yellow("!")} ${issue}`);
      }
    }

    output({
      packages: statuses.map(({ name, version, buildId, issues }) => ({
        name,
        version,
        buildId: buildId || null,
        healthy: issues.length === 0,
        issues,
      })),
    });
  },
});
