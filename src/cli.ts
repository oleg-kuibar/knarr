import { availableParallelism } from "node:os";

// Expand libuv's threadpool to match available CPU cores.
// Must happen before any async I/O (fs, dns, crypto) is dispatched.
process.env.UV_THREADPOOL_SIZE ??= String(Math.max(availableParallelism(), 8));

import {
  defineCommand,
  renderUsage,
  runCommand,
  type ArgsDef,
  type CommandDef,
  type SubCommandsDef,
} from "citty";
import { initFlags, isJsonOutput, isVerbose } from "./utils/logger.js";
import { showBanner } from "./utils/banner.js";
import { consola } from "./utils/console.js";
import { errorWithSuggestion } from "./utils/errors.js";
import { findUnknownFlag, GLOBAL_ARGS, type UnknownFlag } from "./utils/flags.js";
import { output } from "./utils/output.js";

declare const __KNARR_VERSION__: string;

initFlags();

const VERSION = typeof __KNARR_VERSION__ !== "undefined" ? __KNARR_VERSION__ : "0.0.0-dev";

const subCommands: SubCommandsDef = {
  init: () => import("./commands/init.js").then((m) => m.default),
  publish: () => import("./commands/publish.js").then((m) => m.default),
  add: () => import("./commands/add.js").then((m) => m.default),
  use: () => import("./commands/use.js").then((m) => m.default),
  remove: () => import("./commands/remove.js").then((m) => m.default),
  push: () => import("./commands/push.js").then((m) => m.default),
  dev: () => import("./commands/dev.js").then((m) => m.default),
  restore: () => import("./commands/restore.js").then((m) => m.default),
  list: () => import("./commands/list.js").then((m) => m.default),
  status: () => import("./commands/status.js").then((m) => m.default),
  explain: () => import("./commands/explain.js").then((m) => m.default),
  update: () => import("./commands/update.js").then((m) => m.default),
  clean: () => import("./commands/clean.js").then((m) => m.default),
  gc: () => import("./commands/clean.js").then((m) => m.default),
  doctor: () => import("./commands/doctor.js").then((m) => m.default),
  migrate: () => import("./commands/migrate.js").then((m) => m.default),
  reset: () => import("./commands/reset.js").then((m) => m.default),
  rollback: () => import("./commands/rollback.js").then((m) => m.default),
  check: () => import("./commands/check.js").then((m) => m.default),
};

const main = defineCommand({
  meta: {
    name: "knarr",
    version: VERSION,
    description: "Local npm package development - copies built files into consumer node_modules",
  },
  args: GLOBAL_ARGS,
  subCommands,
});

const startupArgs = process.argv.slice(2);
const hasSubcommand = startupArgs.some((arg) => Object.hasOwn(subCommands, arg));
const wantsHelpOrVersion = startupArgs.some(
  (arg) => arg === "--help" || arg === "-h" || arg === "--version"
);

if (!hasSubcommand && !wantsHelpOrVersion && !isJsonOutput() && process.stdin.isTTY) {
  showBanner();
  const selected = await showInteractiveMenu();
  if (selected) {
    // Inject the selected subcommand so citty picks it up
    process.argv.splice(2, 0, selected);
  }
} else if (!hasSubcommand && !wantsHelpOrVersion && !isJsonOutput()) {
  showBanner();
}

async function showInteractiveMenu(): Promise<string | null> {
  // Show brief status
  try {
    const { readConsumerStateSafe } = await import("./core/tracker.js");
    const { resolve } = await import("node:path");
    const { state } = await readConsumerStateSafe(resolve("."));
    const linkCount = Object.keys(state.links).length;
    if (linkCount > 0) {
      consola.info(`${linkCount} package(s) linked in this project`);
    }
  } catch {
    // Not in a consumer project, no status to show
  }

  const selected = await consola.prompt("What would you like to do?", {
    type: "select",
    options: [
      { label: "init     - Set up knarr in this project", value: "init" },
      { label: "publish  - Publish package to the knarr store", value: "publish" },
      { label: "add      - Link a package from the store", value: "add" },
      { label: "use      - Link a local package path", value: "use" },
      { label: "push     - Publish and push to all consumers", value: "push" },
      { label: "dev      - Watch, rebuild, and push continuously", value: "dev" },
      { label: "list     - Show linked packages", value: "list" },
      { label: "status   - Show project status", value: "status" },
      { label: "explain  - Explain linked package state", value: "explain" },
      { label: "help     - Show help", value: "--help" },
    ],
  });

  return selected || null;
}

async function loadCommand(name: string | undefined): Promise<CommandDef | null> {
  if (name === undefined || !Object.hasOwn(subCommands, name)) return null;
  const entry = subCommands[name];
  return (typeof entry === "function" ? await entry() : await entry) ?? null;
}

const rawArgs = process.argv.slice(2);
const commandName = rawArgs.find((arg) => !arg.startsWith("-"));
const command = await loadCommand(commandName);

async function printUsage(): Promise<void> {
  const usage = await renderUsage(command ?? main, command ? main : undefined);
  if (isJsonOutput()) output({ usage });
  else consola.log(`${usage}\n`);
}

function isUsageError(err: unknown): boolean {
  return err instanceof Error && err.name === "CLIError";
}

async function reportRunError(err: unknown): Promise<void> {
  if (isVerbose() && err instanceof Error && err.stack) consola.debug(err.stack);
  if (isUsageError(err) && !isJsonOutput()) await printUsage();
  errorWithSuggestion(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

function reportUnknownFlag(unknown: UnknownFlag): void {
  const scope = commandName ? `knarr ${commandName}` : "knarr";
  const didYouMean = unknown.suggestion ? ` Did you mean "${unknown.suggestion}"?` : "";
  consola.error(
    `Unknown flag "${unknown.flag}" for '${scope}'.${didYouMean} Run '${scope} --help' for the flags it accepts.`
  );
  process.exit(1);
}

async function commandArgs(def: CommandDef | null): Promise<ArgsDef> {
  const args = typeof def?.args === "function" ? def.args() : def?.args;
  return (await args) ?? {};
}

if (rawArgs.includes("--version")) {
  if (isJsonOutput()) output({ version: VERSION });
  else consola.log(VERSION);
} else if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
  await printUsage();
  process.exit(0);
} else {
  const unknown = commandName && !command
    ? null
    : findUnknownFlag(rawArgs, await commandArgs(command));
  if (unknown) {
    reportUnknownFlag(unknown);
  } else {
    try {
      await runCommand(main, { rawArgs });
    } catch (err) {
      await reportRunError(err);
    }
  }
}
