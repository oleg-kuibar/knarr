import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stdin } from "node:process";

const cliRuns = vi.hoisted(() => [] as Promise<void>[]);

vi.mock("citty", async (importOriginal) => {
  const actual = await importOriginal<typeof import("citty")>();
  return {
    ...actual,
    runMain: (...args: Parameters<typeof actual.runMain>) => {
      const run = actual.runMain(...args);
      cliRuns.push(run);
      return run;
    },
  };
});

let dir: string;
let stdout: string[];
let stderr: string[];
let exitCodes: (number | string | null | undefined)[];
const originalArgv = process.argv;
const originalCwd = process.cwd();
const originalIsTTY = stdin.isTTY;

async function runCli(argv: string[], beforeImport?: (modules: { consola: typeof import("../utils/console.js").consola }) => void) {
  process.argv = ["node", "knarr", ...argv];
  vi.resetModules();
  cliRuns.length = 0;
  const { consola } = await import("../utils/console.js");
  beforeImport?.({ consola });
  await import("../cli.js");
  await Promise.all(cliRuns);
  return { stdout: stdout.join("\n"), stderr: stderr.join("\n"), exitCodes };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "KNARR-cli-"));
  process.env.KNARR_HOME = join(dir, "home");
  process.chdir(dir);
  stdout = [];
  stderr = [];
  exitCodes = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.join(" "));
  });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    exitCodes.push(code);
    return undefined as never;
  });
  Object.defineProperty(stdin, "isTTY", { value: undefined, configurable: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.argv = originalArgv;
  process.chdir(originalCwd);
  Object.defineProperty(stdin, "isTTY", { value: originalIsTTY, configurable: true });
  delete process.env.KNARR_HOME;
  await rm(dir, { recursive: true, force: true });
});

describe("knarr CLI entry", () => {
  it("prints the version for --version", async () => {
    const result = await runCli(["--version"]);
    expect(result.stdout).toContain("0.0.0-dev");
    expect(result.exitCodes).toEqual([]);
  });

  it("prints usage listing the subcommands and exits 0 for --help", async () => {
    const result = await runCli(["--help"]);
    expect(result.stdout).toMatch(/knarr/);
    for (const command of ["publish", "push", "dev", "rollback"]) {
      expect(result.stdout).toContain(command);
    }
    expect(result.exitCodes).toEqual([0]);
  });

  it("raises the libuv threadpool size before any I/O", async () => {
    const saved = process.env.UV_THREADPOOL_SIZE;
    delete process.env.UV_THREADPOOL_SIZE;
    try {
      await runCli(["--version"]);
      expect(Number(process.env.UV_THREADPOOL_SIZE)).toBeGreaterThanOrEqual(8);
    } finally {
      if (saved === undefined) delete process.env.UV_THREADPOOL_SIZE;
      else process.env.UV_THREADPOOL_SIZE = saved;
    }
  });

  it("writes only JSON to stdout for a subcommand with --json", async () => {
    const result = await runCli(["list", "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({ packages: [] });
    expect(result.exitCodes).toEqual([]);
  });

  it("shows the banner and exits 1 for an unknown command without a TTY", async () => {
    const result = await runCli(["bogus"]);
    expect(result.stdout).toContain("Local npm package development without symlinks");
    expect(result.stderr).toMatch(/bogus/);
    expect(result.exitCodes).toEqual([1]);
  });

  it("runs the subcommand picked from the interactive menu and reports linked packages", async () => {
    const { addLink } = await import("../core/tracker.js");
    await addLink(dir, "my-lib", {
      version: "1.0.0",
      contentHash: "sha256:abc",
      linkedAt: "2026-01-01T00:00:00.000Z",
      sourcePath: join(dir, "lib"),
      backupExists: false,
      packageManager: "npm",
    });
    Object.defineProperty(stdin, "isTTY", { value: true, configurable: true });
    const asked: string[] = [];

    const result = await runCli([], ({ consola }) => {
      vi.spyOn(consola, "prompt").mockImplementation((message: string) => {
        asked.push(message);
        return Promise.resolve("list");
      });
    });

    expect(asked).toEqual(["What would you like to do?"]);
    expect(result.stdout).toContain("1 package(s) linked in this project");
    expect(result.stdout).toContain("my-lib");
    expect(result.exitCodes).toEqual([]);
  });

  it("falls back to citty's no-command handling when the menu is dismissed", async () => {
    Object.defineProperty(stdin, "isTTY", { value: true, configurable: true });
    const result = await runCli([], ({ consola }) => {
      vi.spyOn(consola, "prompt").mockResolvedValue("");
    });
    expect(result.stdout).toContain("Local npm package development without symlinks");
    expect(result.stdout).not.toContain("package(s) linked");
    expect(result.exitCodes).toHaveLength(1);
  });
});
