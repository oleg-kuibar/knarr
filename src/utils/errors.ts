import { consola } from "./console.js";
import { pc } from "./colors.js";
import { isVerbose } from "./logger.js";

interface Suggestion {
  pattern: RegExp;
  message: string;
}

const SUGGESTIONS: Suggestion[] = [
  {
    pattern: /not found in store/i,
    message: "Run 'knarr publish' in the package directory first, or use --from <path>.",
  },
  {
    pattern: /is not linked/i,
    message: "Run 'knarr add <package>' to link it first.",
  },
  {
    pattern: /No package\.json/i,
    message: "Make sure you're in a valid package directory with a package.json.",
  },
  {
    pattern: /missing 'name'/i,
    message: "Add a 'name' field to your package.json.",
  },
  {
    pattern: /missing 'version'/i,
    message: "Add a 'version' field to your package.json.",
  },
  {
    pattern: /store entry missing/i,
    message: "Re-publish the package with 'knarr publish'.",
  },
  {
    pattern: /EACCES|EPERM/i,
    message: "Permission denied. Try running with elevated privileges or check file ownership.",
  },
  {
    pattern: /ENOSPC/i,
    message: "Disk is full. Free up some space and try again.",
  },
  {
    pattern: /No publishable files/i,
    message: "Check the 'files' field in package.json, or ensure the build output exists.",
  },
  {
    pattern: /private.*package/i,
    message: "Use --private flag to publish private packages.",
  },
  {
    pattern: /Failed to read store entry/i,
    message: "The store may be corrupted. Try 'knarr clean' then re-publish.",
  },
  {
    pattern: /Failed to acquire lock/i,
    message: "Another Knarr process may be running. Wait or delete stale .lk directories.",
  },
  {
    pattern: /not a directory/i,
    message: "Check that the path exists and is a directory.",
  },
  {
    pattern: /timed out/i,
    message: "Set KNARR_HOOK_TIMEOUT to a higher value (in ms) if your scripts need more time.",
  },
  {
    pattern: /written by a newer version of Knarr/i,
    message:
      "Upgrade Knarr to the version that wrote the file. To stay on this version, delete .knarr/state.json and re-run 'knarr add' for each package.",
  },
  {
    pattern: /holds entries Knarr cannot use/i,
    message:
      "Remove the entries named in the warning above from .knarr/state.json, then run the command again.",
  },
  {
    pattern: /state\.json could not be read/i,
    message:
      "Check the file's permissions, or delete .knarr/state.json and re-run 'knarr add' for each package.",
  },
  {
    pattern: /state.*corrupt|corrupt.*state/i,
    message: "Delete .knarr/state.json and re-run 'knarr add' for each package.",
  },
  {
    pattern: /EBUSY/i,
    message: "A file is locked by another process (e.g. dev server). Stop the process and retry.",
  },
  {
    pattern: /Invalid package name/i,
    message: "Package names are lowercase. Use format: package-name or @scope/package-name.",
  },
];

/**
 * A command ending on something the user can fix. Thrown instead of exiting so
 * `finally` blocks still run and the flow stays testable in process; the CLI
 * catches it at the top level and reports it with {@link reportCommandError}.
 */
export class UserError extends Error {
  readonly suggestions: readonly string[];

  constructor(message: string, suggestions: readonly string[] = []) {
    super(message);
    this.name = "UserError";
    this.suggestions = suggestions;
  }
}

export function reportCommandError(err: unknown): void {
  const userError = err instanceof UserError;
  if (!userError && isVerbose() && err instanceof Error && err.stack) consola.debug(err.stack);
  errorWithSuggestion(err instanceof Error ? err.message : String(err));
  if (userError) {
    for (const suggestion of err.suggestions) consola.warn(`Suggestion: ${suggestion}`);
  }
  process.exitCode = 1;
}

/**
 * Log an error with an actionable suggestion if one matches.
 */
export function errorWithSuggestion(message: string): void {
  consola.error(message);
  for (const { pattern, message: suggestion } of SUGGESTIONS) {
    if (pattern.test(message)) {
      consola.info(`${pc.dim("Suggestion:")} ${suggestion}`);
      break;
    }
  }
}
