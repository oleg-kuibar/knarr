import { consola } from "./console.js";
import { isDryRun, isJsonOutput, isNdjsonOutput } from "./logger.js";
import { getMutations, markDryRunJsonReportPrinted } from "./dry-run.js";

/**
 * Print structured data. When --json is active, prints JSON to stdout.
 * When not, does nothing (human-readable output is handled by commands).
 */
export function output(data: unknown): void {
  if (!isJsonOutput()) return;
  const indent = isNdjsonOutput() ? undefined : 2;
  if (isDryRun()) {
    markDryRunJsonReportPrinted();
    if (data && typeof data === "object" && !Array.isArray(data)) {
      console.log(JSON.stringify({
        ...(data as Record<string, unknown>),
        dryRun: true,
        mutations: getMutations(),
      }, null, indent));
    } else {
      console.log(JSON.stringify({ data, dryRun: true, mutations: getMutations() }, null, indent));
    }
    return;
  }
  console.log(JSON.stringify(data, null, indent));
}

/**
 * Suppress human-readable consola output when --json is active.
 * Stdout belongs to the single JSON document; warnings and errors still
 * reach stderr, so a failure says what went wrong.
 * Call at the start of each command's run().
 */
export function suppressHumanOutput(): void {
  if (isJsonOutput()) {
    consola.level = 2;
  }
}
