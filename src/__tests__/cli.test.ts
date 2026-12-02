import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stdin } from "node:process";
import { exists } from "../utils/fs.js";

let dir: string;
let stdout: string[];
let stderr: string[];
let exitCodes: (number | string | null | undefined)[];
const originalArgv = process.argv;
const originalCwd = process.cwd();
const originalIsTTY = stdin.isTTY;

async function runCli(argv: string[], beforeImport?: (modules: { consola: typeof import("../utils/console.js").consola }) => void) {
  process.argv = ["node", "knarr", ...argv];
  process.exitCode = undefined;
  vi.resetModules();
  const { consola } = await import("../utils/console.js");
  beforeImport?.({ consola });
  await import("../cli.js");
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return { stdout: stdout.join("\n"), stderr: stderr.join("\n"), exitCodes, exitCode };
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
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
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
    expect(result.stdout).toBe("0.0.0-dev");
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

  it("exits 1 when a pre-flight error stops knarr push", async () => {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "cli-lib", version: "1.0.0", files: ["dist"], main: "dist/missing.js" })
    );
    const result = await runCli(["push"]);
    expect(result.stderr).toContain("[MISSING_PATH]");
    expect(result.stderr).toContain("--no-check");
    expect(result.exitCode).toBe(1);
    expect(await exists(join(dir, "home", "store", "cli-lib@1.0.0"))).toBe(false);
  });

  it("shows the usage and exits 1 for an unknown command without a TTY", async () => {
    const result = await runCli(["bogus"]);
    expect(result.stdout).toContain("USAGE");
    expect(result.stderr).toMatch(/bogus/);
    expect(result.exitCode).toBe(1);
  });

  it.each(["toString", "__proto__", "constructor", ""])("exits 1 for the unknown command %j", async (name) => {
    const result = await runCli([name]);
    expect(result.stderr).toContain(`Unknown command "${name}"`);
    expect(result.exitCode).toBe(1);
  });

  it.each([
    [["rollback", "--build-id="], '"--build-id" needs a value'],
    [["list", "extra"], 'Unexpected argument "extra" for \'knarr list\''],
    [["reset", "extra", "--yes"], 'Unexpected argument "extra"'],
    [["update", ""], "was given an empty argument"],
  ])("rejects %j before the command runs", async (argv, message) => {
    const result = await runCli(argv);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
    expect(result.exitCode).toBe(1);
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

  it("rejects an unknown flag before the command runs", async () => {
    const result = await runCli(["list", "--bogus"]);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('Unknown flag "--bogus"');
    expect(result.exitCode).toBe(1);
  });

  it("rejects a command flag placed before the command instead of running without it", async () => {
    const result = await runCli(["--no-scripts", "publish"]);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('Unknown flag "--no-scripts"');
    expect(result.exitCode).toBe(1);
  });

  it("names the closest known flag for a mistyped global flag", async () => {
    const result = await runCli(["publish", "--dryrun"]);
    expect(result.stderr).toContain('Unknown flag "--dryrun"');
    expect(result.stderr).toContain("--dry-run");
    expect(result.exitCode).toBe(1);
  });

  it("accepts the global flags on a command that declares none", async () => {
    const result = await runCli(["status", "--verbose", "--json"]);
    expect(() => JSON.parse(result.stdout)).not.toThrow();
    expect(result.exitCodes).toEqual([]);
  });

  it("honors a global flag in the camelCase spelling it accepts", async () => {
    const result = await runCli(["list", "--dryRun", "--json"]);
    expect(JSON.parse(result.stdout)).toMatchObject({ dryRun: true });
  });

  it("honors a global flag given as --flag=value", async () => {
    const result = await runCli(["list", "--json=true"]);
    expect(JSON.parse(result.stdout)).toEqual({ packages: [] });
  });

  it("treats --no-dry-run as off", async () => {
    const result = await runCli(["list", "--dry-run", "--no-dry-run", "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({ packages: [] });
  });

  it("prints the version as one JSON document and no usage text for --version --json", async () => {
    const result = await runCli(["--version", "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({ version: "0.0.0-dev" });
    expect(result.exitCodes).toEqual([]);
  });

  it("keeps stdout empty for a usage error with --json", async () => {
    const result = await runCli(["--json"]);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("No command specified");
    expect(result.exitCode).toBe(1);
  });

  it("rejects an invalid --role value instead of silently choosing consumer", async () => {
    const result = await runCli(["init", "--role", "librry", "--yes"]);
    expect(result.stderr).toContain("librry");
    expect(result.exitCode).toBe(1);
    expect(await exists(join(dir, ".knarr", "state.json"))).toBe(false);
  });

  it("stops on an invalid link name in state.json instead of listing the rest as the whole truth", async () => {
    await mkdir(join(dir, ".knarr"), { recursive: true });
    const entry = {
      version: "1.0.0",
      contentHash: "sha256:abc",
      linkedAt: "2026-01-01T00:00:00.000Z",
      sourcePath: join(dir, "lib"),
      backupExists: false,
      packageManager: "npm",
    };
    await writeFile(
      join(dir, ".knarr", "state.json"),
      `{"version":"1","links":{"__proto__":${JSON.stringify(entry)},"good-lib":${JSON.stringify(entry)}}}`
    );

    const result = await runCli(["list", "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({ packages: [] });
    expect(result.stderr).toContain("__proto__");
    expect(result.stderr).toContain("holds entries Knarr cannot use");
    expect(result.exitCode).toBe(1);
  });

  it("reports an invalid package name argument as an error, not a dumped exception", async () => {
    const result = await runCli(["explain", "React"]);
    expect(result.stderr).toContain('Invalid package name "React"');
    expect(result.stderr).not.toContain("Error:");
    expect(result.exitCode).toBe(1);
  });

  it("falls back to citty's no-command handling when the menu is dismissed", async () => {
    Object.defineProperty(stdin, "isTTY", { value: true, configurable: true });
    const result = await runCli([], ({ consola }) => {
      vi.spyOn(consola, "prompt").mockResolvedValue("");
    });
    expect(result.stdout).toContain("Local npm package development without symlinks");
    expect(result.stdout).not.toContain("package(s) linked");
    expect(result.exitCode).toBe(1);
  });
});
