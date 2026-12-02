import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCommand, type ArgsDef, type CommandDef } from "citty";
import { vi } from "vitest";
import useCommand from "../../commands/use.js";
import { initFlags } from "../../utils/logger.js";
import { suppressHumanOutput } from "../../utils/output.js";
import { resetMutations } from "../../utils/dry-run.js";
import { consola } from "../../utils/console.js";
import { reportCommandError } from "../../utils/errors.js";

export interface Sandbox {
  home: string;
  lib: string;
  consumer: string;
}

export interface CliRun<T = unknown> {
  value: T | undefined;
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
  prompts: string[];
  json: any;
}

export async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `KNARR-${prefix}-`));
}

export async function writeLibrary(
  dir: string,
  options: { name?: string; version?: string; content?: string; extra?: Record<string, unknown> } = {}
): Promise<void> {
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeJson(join(dir, "package.json"), {
    name: options.name ?? "test-lib",
    version: options.version ?? "1.0.0",
    main: "dist/index.js",
    files: ["dist"],
    ...options.extra,
  });
  await writeFile(join(dir, "dist", "index.js"), `module.exports = ${JSON.stringify(options.content ?? "v1")};`);
}

export async function writeConsumer(dir: string, extra: Record<string, unknown> = {}): Promise<void> {
  await writeJson(join(dir, "package.json"), { name: "test-app", version: "1.0.0", ...extra });
  await writeFile(join(dir, "package-lock.json"), "{}");
  await mkdir(join(dir, "node_modules"), { recursive: true });
}

export async function createSandbox(): Promise<Sandbox> {
  const home = await makeTempDir("home");
  const lib = await makeTempDir("lib");
  const consumer = await makeTempDir("consumer");
  process.env.KNARR_HOME = home;
  await writeLibrary(lib, { content: "hello" });
  await writeConsumer(consumer);
  return { home, lib, consumer };
}

export async function destroySandbox(sandbox: Sandbox): Promise<void> {
  delete process.env.KNARR_HOME;
  await Promise.all(
    [sandbox.home, sandbox.lib, sandbox.consumer].map((dir) => rm(dir, { recursive: true, force: true }))
  );
}

class ExitSignal extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

export async function runIn<T>(
  cwd: string,
  flags: string[],
  fn: () => Promise<T>,
  answers?: unknown[]
): Promise<CliRun<T>> {
  const originalArgv = process.argv;
  const originalCwd = process.cwd();
  const originalLevel = consola.level;
  const originalExitCode = process.exitCode;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const prompts: string[] = [];
  const pending = [...(answers ?? [])];
  const capture = (sink: string[]) => (...args: unknown[]) => {
    sink.push(args.map(String).join(" "));
  };
  const spies: { mockRestore(): void }[] = [
    vi.spyOn(console, "log").mockImplementation(capture(stdout)),
    vi.spyOn(console, "info").mockImplementation(capture(stdout)),
    vi.spyOn(console, "warn").mockImplementation(capture(stderr)),
    vi.spyOn(console, "error").mockImplementation(capture(stderr)),
    vi.spyOn(console, "debug").mockImplementation(capture(stderr)),
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitSignal(code);
    }) as typeof process.exit),
  ];
  if (answers) {
    spies.push(
      vi.spyOn(consola, "prompt").mockImplementation((async (message: string) => {
        prompts.push(message);
        if (pending.length === 0) throw new Error(`Unexpected prompt: ${message}`);
        const answer = pending.shift();
        return typeof answer === "function" ? answer() : answer;
      }) as any)
    );
  }

  process.argv = ["node", "knarr", ...flags];
  process.exitCode = undefined;
  initFlags();
  suppressHumanOutput();
  resetMutations();
  process.chdir(cwd);
  let value: T | undefined;
  let exitCode: number | undefined;
  try {
    value = await fn();
    exitCode = typeof process.exitCode === "number" ? process.exitCode : undefined;
  } catch (err) {
    if (err instanceof ExitSignal) {
      exitCode = err.code;
    } else {
      reportCommandError(err);
      exitCode = 1;
    }
  } finally {
    process.chdir(originalCwd);
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    initFlags();
    resetMutations();
    consola.level = originalLevel;
    for (const spy of spies) spy.mockRestore();
  }

  const out = stdout.join("\n");
  return {
    value,
    exitCode,
    stdout: out,
    stderr: stderr.join("\n"),
    prompts,
    json: flags.includes("--json") && out.trim() ? JSON.parse(out) : undefined,
  };
}

export function runCli<T extends ArgsDef>(
  cmd: CommandDef<T>,
  rawArgs: string[],
  options: { cwd: string; flags?: string[]; answers?: unknown[] }
): Promise<CliRun> {
  return runIn(options.cwd, options.flags ?? ["--json"], () => runCommand(cmd, { rawArgs }), options.answers);
}

export async function linkLib(sandbox: Sandbox, consumer: string = sandbox.consumer): Promise<CliRun> {
  const run = await runCli(useCommand, [sandbox.lib, "--skip-build", "--yes"], { cwd: consumer });
  if (run.exitCode !== undefined) throw new Error(`knarr use failed: ${run.stderr}`);
  return run;
}

export async function linkLibWithCli(sandbox: Sandbox): Promise<void> {
  await writeFile(join(sandbox.lib, "dist", "cli.js"), "console.log('cli');");
  await linkLib(sandbox);
}

export async function breakInstalledCopy(sandbox: Sandbox): Promise<void> {
  const dist = join(sandbox.consumer, "node_modules", "test-lib", "dist");
  await rm(join(dist, "index.js"));
  await writeFile(join(dist, "cli.js"), "console.log('CLI');");
}

export async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf-8"));
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2));
}

export function registryPath(home: string): string {
  return join(home, "consumers.json");
}

export async function readRegistry(home: string): Promise<Record<string, string[]>> {
  const file = await readJson(registryPath(home));
  return file.consumers;
}

export async function writeRegistry(
  home: string,
  consumers: Record<string, string[]>
): Promise<void> {
  await writeJson(registryPath(home), { version: "1", consumers });
}
