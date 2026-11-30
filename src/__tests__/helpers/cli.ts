import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCommand, type ArgsDef, type CommandDef } from "citty";
import { vi } from "vitest";
import useCommand from "../../commands/use.js";
import { initFlags } from "../../utils/logger.js";
import { resetMutations } from "../../utils/dry-run.js";
import { consola } from "../../utils/console.js";

export interface Sandbox {
  home: string;
  lib: string;
  consumer: string;
}

export interface CliRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  json: any;
}

export async function createSandbox(): Promise<Sandbox> {
  const home = await mkdtemp(join(tmpdir(), "KNARR-home-"));
  const lib = await mkdtemp(join(tmpdir(), "KNARR-lib-"));
  const consumer = await mkdtemp(join(tmpdir(), "KNARR-consumer-"));
  process.env.KNARR_HOME = home;

  await writeFile(
    join(lib, "package.json"),
    JSON.stringify({ name: "test-lib", version: "1.0.0", main: "dist/index.js", files: ["dist"] })
  );
  await mkdir(join(lib, "dist"), { recursive: true });
  await writeFile(join(lib, "dist", "index.js"), 'module.exports = "hello";');

  await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "test-app", version: "1.0.0" }));
  await writeFile(join(consumer, "package-lock.json"), "{}");
  await mkdir(join(consumer, "node_modules"), { recursive: true });

  return { home, lib, consumer };
}

export async function destroySandbox(sandbox: Sandbox): Promise<void> {
  delete process.env.KNARR_HOME;
  await Promise.all(
    [sandbox.home, sandbox.lib, sandbox.consumer].map((dir) => rm(dir, { recursive: true, force: true }))
  );
}

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

export async function runCli<T extends ArgsDef>(
  cmd: CommandDef<T>,
  rawArgs: string[],
  options: { cwd: string; flags?: string[] }
): Promise<CliRun> {
  const flags = options.flags ?? ["--json"];
  const originalArgv = process.argv;
  const originalCwd = process.cwd();
  const originalLevel = consola.level;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const capture = (sink: string[]) => (...args: unknown[]) => {
    sink.push(args.map(String).join(" "));
  };
  const spies = [
    vi.spyOn(console, "log").mockImplementation(capture(stdout)),
    vi.spyOn(console, "info").mockImplementation(capture(stdout)),
    vi.spyOn(console, "warn").mockImplementation(capture(stderr)),
    vi.spyOn(console, "error").mockImplementation(capture(stderr)),
    vi.spyOn(console, "debug").mockImplementation(capture(stderr)),
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitSignal(code ?? 0);
    }) as typeof process.exit),
  ];

  process.argv = ["node", "knarr", ...flags];
  initFlags();
  resetMutations();
  process.chdir(options.cwd);
  let exitCode: number | null = null;
  try {
    await runCommand(cmd, { rawArgs });
  } catch (err) {
    if (!(err instanceof ExitSignal)) throw err;
    exitCode = err.code;
  } finally {
    process.chdir(originalCwd);
    process.argv = originalArgv;
    initFlags();
    resetMutations();
    consola.level = originalLevel;
    for (const spy of spies) spy.mockRestore();
  }

  const out = stdout.join("\n");
  return {
    exitCode,
    stdout: out,
    stderr: stderr.join("\n"),
    json: flags.includes("--json") && out.trim() ? JSON.parse(out) : undefined,
  };
}

export async function linkLib(sandbox: Sandbox, consumer: string = sandbox.consumer): Promise<CliRun> {
  const run = await runCli(useCommand, [sandbox.lib, "--skip-build", "--yes"], { cwd: consumer });
  if (run.exitCode !== null) throw new Error(`knarr use failed: ${run.stderr}`);
  return run;
}

export async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf-8"));
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2));
}
