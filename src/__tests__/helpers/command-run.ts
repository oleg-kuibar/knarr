import { vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCommand, type CommandDef } from "citty";
import { consola } from "../../utils/console.js";
import { initFlags } from "../../utils/logger.js";
import { resetMutations } from "../../utils/dry-run.js";

export interface CliRun<T> {
  value: T | undefined;
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
  prompts: string[];
  json(): any;
}

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

export async function runIn<T>(
  dir: string,
  flags: string[],
  fn: () => Promise<T>,
  answers: unknown[] = []
): Promise<CliRun<T>> {
  const originalCwd = process.cwd();
  const originalArgv = [...process.argv];
  const originalLevel = consola.level;
  const originalExitCode = process.exitCode;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const prompts: string[] = [];
  const pending = [...answers];

  const spies = [
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdout.push(args.join(" "));
    }),
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      stderr.push(args.join(" "));
    }),
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderr.push(args.join(" "));
    }),
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as typeof process.exit),
    vi.spyOn(consola, "prompt").mockImplementation((async (message: string) => {
      prompts.push(message);
      if (pending.length === 0) throw new Error(`Unexpected prompt: ${message}`);
      return pending.shift();
    }) as any),
  ];

  process.argv = ["node", "knarr", ...flags];
  process.exitCode = undefined;
  initFlags();
  resetMutations();
  process.chdir(dir);

  let value: T | undefined;
  let exitCode: number | undefined;
  try {
    value = await fn();
    exitCode = typeof process.exitCode === "number" ? process.exitCode : undefined;
  } catch (err) {
    if (!(err instanceof ExitCalled)) throw err;
    exitCode = err.code;
  } finally {
    process.chdir(originalCwd);
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    initFlags();
    resetMutations();
    consola.level = originalLevel;
    for (const spy of spies) spy.mockRestore();
  }

  return {
    value,
    exitCode,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    prompts,
    json: () => JSON.parse(stdout.join("\n")),
  };
}

export function runCli(
  dir: string,
  command: CommandDef<any>,
  rawArgs: string[],
  answers: unknown[] = []
): Promise<CliRun<unknown>> {
  return runIn(dir, rawArgs, () => runCommand(command, { rawArgs }), answers);
}

export async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `KNARR-${prefix}-`));
}

export async function writeLibrary(
  dir: string,
  options: {
    name?: string;
    version?: string;
    content?: string;
    extra?: Record<string, unknown>;
  } = {}
): Promise<void> {
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: options.name ?? "test-lib",
        version: options.version ?? "1.0.0",
        main: "dist/index.js",
        files: ["dist"],
        ...options.extra,
      },
      null,
      2
    )
  );
  await writeFile(
    join(dir, "dist", "index.js"),
    `module.exports = ${JSON.stringify(options.content ?? "v1")};`
  );
}

export async function writeConsumer(
  dir: string,
  extra: Record<string, unknown> = {}
): Promise<void> {
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "test-app", version: "1.0.0", ...extra }, null, 2)
  );
  await writeFile(join(dir, "package-lock.json"), "{}");
  await mkdir(join(dir, "node_modules"), { recursive: true });
}
