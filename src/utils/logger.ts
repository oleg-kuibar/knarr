import { consola } from "./console.js";
import { booleanFlag } from "./flags.js";

let _verbose = false;
let _dryRun = false;
let _jsonOutput = false;
let _ndjsonOutput = false;

/**
 * Initialize global flags from process.argv.
 * Must be called before runMain() in cli.ts.
 */
export function initFlags(): void {
  const rawArgs = process.argv.slice(2);
  _verbose = booleanFlag(rawArgs, "verbose", "v");
  _dryRun = booleanFlag(rawArgs, "dry-run");
  _jsonOutput = booleanFlag(rawArgs, "json");
  _ndjsonOutput = false;
  if (_verbose) consola.level = 4;
}

export function setNdjsonOutput(): void {
  _ndjsonOutput = true;
}

export function isNdjsonOutput(): boolean {
  return _ndjsonOutput;
}

export function isVerbose(): boolean {
  return _verbose;
}

export function isDryRun(): boolean {
  return _dryRun;
}

export function isJsonOutput(): boolean {
  return _jsonOutput;
}

/** Log a debug message only when --verbose is active */
export function verbose(msg: string, ...args: unknown[]): void {
  if (_verbose) consola.debug(msg, ...args);
}
